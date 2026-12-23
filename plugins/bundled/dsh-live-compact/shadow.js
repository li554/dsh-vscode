/**
 * 备份文件。按会话分目录，默认上限 256MB，快满时删最老的。
 * Shadow files live in per-session directories. Default cap is 256MB; delete the oldest when nearly full.
 *
 * 删除顺序：根目录旧文件，死会话，当前会话的旧文件。
 * 不删当前卡片指向的文件，也不删别的还活着的会话。ENOENT 当成已经删掉。
 * Delete legacy root files, then dead sessions, then old files of the current session.
 * Never delete the current card's file or another live session. ENOENT counts as already freed.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { performance } from "node:perf_hooks";
import { getEnvironmentData, isMainThread, setEnvironmentData, threadId, workerData } from "node:worker_threads";
import {
  constants as fsConstants,
  closeSync,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join, resolve, win32 } from "node:path";

const DRIVE_ROOT = /^[A-Za-z]:[\\/]/;
const HYBRID_NAME = /^(?:ingress-[a-f0-9]{64}\.raw|fold-[a-f0-9-]{36}\.txt|(?:fold-[a-f0-9-]{36}|ingress-[a-f0-9]{64})\.json)$/;
const PLUGIN_NAME = /^(?:(?:cut|official|shadow)-\d+-[0-9a-f]{8}|raw-[0-9a-f]{16}|\d+-[0-9a-f]{8}-[0-9a-f]{8}|\d+-[0-9a-f]{8,16})\.txt$/;
let cachedSid = "";
const lockedDirs = new Map();
const lockedFiles = new Map();
// 锁表硬上界（P1-4）：两张表只是"该路径已完成 ACL 收紧"的记忆缓存，不是锁本身；
// 真正的锁是固化在文件/目录上的 DACL（win32）或权限位（其他平台），不受本表影响。
// 淘汰安全性论证：
// 1. 淘汰 ≠ 解锁——条目被淘汰后，下次 tightenShadow 对该路径只是重新执行一次
//    幂等的收紧 runner；runner 失败仍抛 ESHADOWACCESS 并触发 fuse（fail-closed），
//    绝不会把"拿不到锁"变成"绕过锁"。
// 2. 名字一次性不变式——raw 分片名 = sha256(toolCallId) 前 16 hex（raw.js rawName），
//    cut/official/shadow 分片名含随机 hex，staging tmp 名含 randomBytes(8)：
//    名字全局唯一、绝不复用，被淘汰的路径键不会被新文件继承，因此既不会出现
//    "同名新文件误命中旧缓存"，也不会造成同名双重加锁。
// 3. 即便假设发生同名重建，tightenShadow 的缓存命中还需通过 sameAccessEntry 的
//    dev:ino:birthtimeNs 身份比对，身份不同必 miss，旧对象的 ACL 记忆绝不会套到
//    新对象上。
// 正常情况下 rotation 会随删除同步回收条目（见 releaseLockedFile），锁表规模随
// 磁盘存活分片数收敛；本上界 4096 只是兜底（写入失败清理路径等残留）。
const MAX_LOCK_ENTRIES = 4096;
let shadowFuseState = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
const shadowWarnings = new Set();
const DECISION_ROTATION_INTERVAL_MS = 1000;
const decisionRotationAt = new Map();
const decisionUsageBytes = new Map();
const decisionUsageMtime = new Map();

// No shared byte ledger. A positively dead holder leaves an immutable fence:
// recovery enables the original shared scans, never ownership or an estimate.
const ROTATION_LOCK = ".spine-rotation.lock";
const ROTATION_OWNER = ".spine-rotation.owner";
const ROTATION_SHARED = ".spine-rotation.shared";
const ROTATION_RECOVERED = ".spine-rotation.recovered";
const RAW_PINS_NAME = ".spine-raw-pins.json";
const RAW_PIN_JOURNAL_RE = /^\.spine-raw-pin-(\d+)-[0-9a-f]{16}\.json$/;
const MAX_RAW_PIN_JOURNAL_BYTES = 1024;
const RAW_PIN_FILE_RE = /^raw-[0-9a-f]{16}\.txt$/;
const CUT_BACKUP_NAME_RE = /^cut-\d+-[0-9a-f]{8}\.txt$/;
const PENDING_BACKUP_NAME_RE = /^(?:cut|official)-\d+-[0-9a-f]{8}\.txt$/;
const PENDING_SIDECAR_NAME_RE = /^((?:cut|official)-\d+-[0-9a-f]{8}\.txt)\.pending$/;
const MAX_PENDING_SIDECAR_BYTES = 512;
const MAX_RAW_PINS_BYTES = 512 * 1024;
const MAX_RAW_PIN_ENTRIES = 8192;
const RAW_PIN_BUS_SYMBOL = Symbol.for("dsh-live-compact.shadowRawPinBus.v15");
const RAW_PIN_BUS_ENV_KEY = "dsh-live-compact.shadowRawPinBus.v15";
const RAW_PIN_BUS_ALL_SYMBOL = Symbol.for("dsh-live-compact.shadowRawPinBusAll.v1");
const WORKER_HOOK_SYMBOL = Symbol.for("dsh-live-compact.workerExitHook.v1");
const HOST_OWNERS_SYMBOL = Symbol.for("dsh-live-compact.hostOwners.v1");
const RAW_PIN_BUS_HEADER = 5; // [0]=primaryHostOwnerTag, [1]=busId, [2]=ringCursor, [3]=globalEpoch, [4]=hostOwnerOverflow
const RAW_PIN_BUS_SLOTS = 4096; // Lock-free insert-only open-addressed table (no eviction, no -1n lock state)
const RAW_PIN_BUS_STRIDE = 2; // [dirTag, maxSeq]
const RAW_PIN_SKETCH_OFFSET = RAW_PIN_BUS_HEADER + RAW_PIN_BUS_SLOTS * RAW_PIN_BUS_STRIDE;
const RAW_PIN_SKETCH_WIDTH = 2048; // 2-row Count-Min Max-Sketch for overflow sessions (monotonic, zero eviction)
const RAW_PIN_SKETCH_ROWS = 2;
const RAW_PIN_RING_OFFSET = RAW_PIN_SKETCH_OFFSET + RAW_PIN_SKETCH_ROWS * RAW_PIN_SKETCH_WIDTH;
const RAW_PIN_RING_SIZE = 1024;
const RAW_PIN_RING_STRIDE = 3; // [publishedSeq, dirTag, fileTag]
const LIVE_PENDING_OFFSET = RAW_PIN_RING_OFFSET + RAW_PIN_RING_SIZE * RAW_PIN_RING_STRIDE;
const LIVE_PENDING_SLOTS = 512;
const LIVE_PENDING_STRIDE = 3; // [pathTag, refCount, ownerTag]
const LIVE_PENDING_OVERFLOW_OFFSET = LIVE_PENDING_OFFSET + LIVE_PENDING_SLOTS * LIVE_PENDING_STRIDE;
const LIVE_PENDING_OVERFLOW_SLOTS = 512;
const LIVE_PENDING_OVERFLOW_STRIDE = 2; // [ownerTag, count]
const HOST_OWNERS_OFFSET = LIVE_PENDING_OVERFLOW_OFFSET + LIVE_PENDING_OVERFLOW_SLOTS * LIVE_PENDING_OVERFLOW_STRIDE;
const HOST_OWNERS_SLOTS = 64;
const ACTIVE_WORKERS_OFFSET = HOST_OWNERS_OFFSET + HOST_OWNERS_SLOTS;
const ACTIVE_WORKERS_SLOTS = 256;
const ACTIVE_WORKERS_STRIDE = 2; // [ownerTag, workerThreadId]
const ACTIVE_WRITES_OFFSET = ACTIVE_WORKERS_OFFSET + ACTIVE_WORKERS_SLOTS * ACTIVE_WORKERS_STRIDE;
const ACTIVE_WRITES_SLOTS = 256;
const ACTIVE_WRITES_STRIDE = 2; // [writeTokenTag, threadId]
const STRANDED_WXI_OFFSET = ACTIVE_WRITES_OFFSET + ACTIVE_WRITES_SLOTS * ACTIVE_WRITES_STRIDE;
const STRANDED_WXI_SLOTS = 256;
const STRANDED_WXI_STRIDE = 7; // [tokenTag, pathInodeTag, expectedBytes, sha0, sha1, sha2, sha3]
const STRANDED_WXI_OVERFLOW_OFFSET = STRANDED_WXI_OFFSET + STRANDED_WXI_SLOTS * STRANDED_WXI_STRIDE;
const RAW_PIN_BUS_LENGTH = STRANDED_WXI_OVERFLOW_OFFSET + 1;
const RAW_PIN_BUS_BYTES = RAW_PIN_BUS_LENGTH * BigInt64Array.BYTES_PER_ELEMENT;
const localObservedRawPinSeq = new Map();
const activeWorkerOwners = new Set();
const inFlightReleasableClaims = new Set();
let standaloneWorkerExitHooked = false;
const LINK_UNSUPPORTED_CODES = new Set(["EPERM", "ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EINVAL", "EXDEV"]);
const USAGE_MAX_AGE_MS = 60_000;
const rotationOwner = /^[0-9a-f]{48}$/.test(workerData?.spineOwner || "")
  ? workerData.spineOwner
  : randomBytes(24).toString("hex");
let rotationScope = null;
let shadowUsage = null;

export function shadowDirectory(env = process.env) {
  return env.SPINE_SHADOW_DIR || defaultShadowDirectory(env);
}

function defaultShadowDirectory(env = process.env) {
  return join(env.DSH_HOME || join(homedir(), ".dsh"), "compaction-spine", "shadow");
}

function realDirectory(dir) {
  return realpathSync.native(dir);
}

export function directoryIdentity(dir) {
  const info = statSync(dir, { bigint: true });
  if (!info.isDirectory() || info.ino <= 0n) return "";
  return `${info.dev}:${info.ino}`;
}

function coordinationError(cause) {
  const error = new Error("spine: shadow rotation coordination unavailable; backup refused", { cause });
  error.code = "ESHADOWBUSY";
  return error;
}

function touchExclusive(file, body = "") {
  let fd;
  try {
    fd = openSync(file, "wx", 0o600);
    writeFileSync(fd, body);
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function readRotationOwner(file) {
  if (!lstatSync(file).isFile()) throw new Error("shadow owner is not a regular file");
  const fd = openSync(file, "r");
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile() || info.size <= 0n || info.size > 256n) throw new Error("invalid shadow owner size");
    const buffer = Buffer.alloc(257);
    const count = readSync(fd, buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, count).toString("utf8");
    const record = JSON.parse(text);
    if (count !== Number(info.size) || record?.v !== 1 ||
        !Number.isSafeInteger(record.pid) || record.pid <= 0 || record.pid > 0x7fffffff ||
        !/^[0-9a-f]{48}$/.test(record.id) || `${JSON.stringify({ v: 1, pid: record.pid, id: record.id })}\n` !== text) {
      throw new Error("invalid shadow owner record");
    }
    return record;
  } finally {
    closeSync(fd);
  }
}

function rotationOwnerText(record) {
  return `${JSON.stringify({ v: 1, pid: record.pid, id: record.id })}\n`;
}

function publishRotationOwner(file, record) {
  const temp = `${file}.${randomBytes(24).toString("hex")}.tmp`;
  let fd;
  try {
    fd = openSync(temp, "wx", 0o600);
    writeFileSync(fd, rotationOwnerText(record));
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    // The rotation lock serializes owner claims. Remove only the stale owner
    // after its PID was proven dead, then publish the complete replacement.
    try { unlinkSync(file); } catch (error) { if (error?.code !== "ENOENT") throw error; }
    renameSync(temp, file);
  } finally {
    if (fd !== undefined) closeSync(fd);
    try { unlinkSync(temp); } catch {}
  }
}

function ownerProcessAlive(record) {
  try {
    process.kill(record.pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

function claimRotationOwner(file) {
  const next = { pid: process.pid, id: rotationOwner };
  let current;
  try {
    current = readRotationOwner(file);
  } catch (error) {
    if (error?.code !== "ENOENT") return false;
  }
  if (current) {
    if (current.pid === next.pid && current.id === next.id) return true;
    if (ownerProcessAlive(current)) return false;
  }
  try {
    publishRotationOwner(file, next);
    return readRotationOwner(file).pid === next.pid && readRotationOwner(file).id === next.id;
  } catch {
    return false;
  }
}

function rotationRecordText(record) {
  return `${JSON.stringify({ v: 1, pid: record.pid, id: record.id })}\n`;
}

function readRotationRecord(file) {
  // Reject directories (including old empty locks), symlinks and special files
  // before opening. Neither malformed nor oversized metadata proves death.
  if (!lstatSync(file).isFile()) throw new Error("shadow holder is not a regular file");
  const fd = openSync(file, "r");
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile() || info.size <= 0n || info.size > 256n) throw new Error("invalid shadow holder size");
    const buffer = Buffer.alloc(257);
    const count = readSync(fd, buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, count).toString("utf8");
    const record = JSON.parse(text);
    if (count !== Number(info.size) || record?.v !== 1 ||
        !Number.isSafeInteger(record.pid) || record.pid <= 0 || record.pid > 0x7fffffff ||
        !/^[0-9a-f]{48}$/.test(record.id) || rotationRecordText(record) !== text) {
      throw new Error("invalid shadow holder record");
    }
    return { ...record, identity: `${info.dev}:${info.ino}` };
  } finally {
    closeSync(fd);
  }
}

function sameRotationRecord(left, right) {
  return left.pid === right.pid && left.id === right.id;
}

function publishRotationRecord(file, record) {
  const temp = `${file}.${randomBytes(24).toString("hex")}.tmp`;
  let fd;
  let created = false;
  try {
    fd = openSync(temp, "wx", 0o600);
    created = true;
    writeFileSync(fd, rotationRecordText(record));
    fsyncSync(fd);
    const info = fstatSync(fd, { bigint: true });
    const published = { ...record, identity: `${info.dev}:${info.ino}` };
    closeSync(fd);
    fd = undefined;
    // Same-directory hard links atomically publish a complete, closed file on
    // POSIX and Windows. Unlike rename, link never replaces an existing lock.
    try { linkSync(temp, file); } catch (cause) {
      // Only a failure of this operation proves that hardlink publication is
      // unsupported. Permission, I/O and other ambiguous errors stay closed.
      if (!["ENOTSUP", "EOPNOTSUPP", "ENOSYS"].includes(cause?.code)) throw cause;
      const error = new Error("shadow hardlink publication unsupported", { cause });
      error.code = "ESHADOWLINKUNSUPPORTED";
      throw error;
    }
    return published;
  } finally {
    if (fd !== undefined) closeSync(fd);
    // The temp is only an extra name. Cleanup must neither hide publication's
    // outcome nor discard the exact ownership handle of an already live lock.
    if (created) { try { unlinkSync(temp); } catch {} }
  }
}

function syncRotationDirectory(root) {
  // Node cannot open/flush directory handles on Windows. The marker files are
  // flushed there too; POSIX also flushes their directory entries.
  if (process.platform === "win32") return;
  const fd = openSync(root, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function persistRotationFence(root, name) {
  const file = join(root, name);
  const fd = openSync(file, "a", 0o600);
  let identity;
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile()) throw new Error("invalid shadow fence");
    identity = `${info.dev}:${info.ino}`;
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  syncRotationDirectory(root);
  return identity;
}

function persistRotationShared(root) {
  return persistRotationFence(root, ROTATION_SHARED);
}

function linklessRecoveryName(record) {
  // An empty file's name atomically records the complete proven-dead token;
  // unlike writing JSON via wx, a crash cannot expose a partial recovery record.
  return `${ROTATION_RECOVERED}-${record.pid}-${record.id}`;
}

function hasLinklessRecovery(root, record) {
  try {
    const info = lstatSync(join(root, linklessRecoveryName(record)));
    if (!info.isFile() || info.size !== 0) throw new Error("invalid shadow recovery fence");
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

function publishLinklessRecovery(root, record) {
  let fd;
  try {
    fd = openSync(join(root, linklessRecoveryName(record)), "wx", 0o600);
  } catch (error) {
    if (error?.code === "EEXIST" && hasLinklessRecovery(root, record)) return;
    throw error;
  }
  try { fsyncSync(fd); } finally { closeSync(fd); }
  if (!hasLinklessRecovery(root, record)) throw new Error("shadow recovery fence disappeared");
}

function verifyRotationGuard(root, identity, guard) {
  if (identity && directoryIdentity(root) !== identity) throw new Error("shadow directory identity changed");
  if (!guard.record) {
    const fence = lstatSync(join(root, ROTATION_SHARED), { bigint: true });
    if (!guard.sharedIdentity || !fence.isFile() || `${fence.dev}:${fence.ino}` !== guard.sharedIdentity) {
      throw new Error("shadow shared fence identity changed");
    }
    try { lstatSync(join(root, ROTATION_LOCK)); } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    throw new Error("shadow transaction appeared during shared fallback");
  }
  const current = readRotationRecord(join(root, ROTATION_LOCK));
  if (!sameRotationRecord(current, guard.record) || current.identity !== guard.record.identity) {
    throw new Error("shadow lock identity changed");
  }
}

function releaseRotationGuard(root, identity, guard) {
  verifyRotationGuard(root, identity, guard);
  if (guard.owned) unlinkSync(join(root, ROTATION_LOCK));
}

function acquireRotationGuard(root, identity) {
  const lock = join(root, ROTATION_LOCK);
  // A host transaction gets a fresh fence token every time. Managed workers
  // keep their stable owner token so a timed-out parent can recover exactly
  // the worker-held lock without touching another transaction.
  const transactionId = workerData?.spineWorker === 1
    ? rotationOwner
    : randomBytes(24).toString("hex");
  const record = { pid: process.pid, id: transactionId };
  let guard;
  try {
    const published = publishRotationRecord(lock, record);
    guard = { owned: true, record: published };
    verifyRotationGuard(root, identity, guard);
    return guard;
  } catch (error) {
    shadowUsage = null;
    if (guard) {
      // Publication succeeded, but acquisition never returned its ownership
      // handle. Retry validation before releasing only that exact root/object/
      // record; a replacement or an unreadable guard must remain untouched.
      try { releaseRotationGuard(root, identity, guard); } catch {}
      throw error;
    }
    if (error?.code === "ESHADOWLINKUNSUPPORTED") {
      // Fence out all future exclusive estimates BEFORE observing a possible
      // earlier transaction. An exclusive owner publishes its lock first, so
      // absence after this durable fence cannot hide an active exclusive scope.
      const sharedIdentity = persistRotationShared(root);
      let observed;
      try { observed = readRotationRecord(lock); } catch (failure) {
        if (failure?.code !== "ENOENT") throw failure;
        const guard = { owned: false, sharedIdentity, linkless: true };
        verifyRotationGuard(root, identity, guard);
        return guard;
      }
      return recoverRotationGuard(root, identity, { owned: false, record: observed, linkless: true });
    }
    try { touchExclusive(join(root, ROTATION_SHARED)); } catch {}
    if (error?.code !== "EEXIST") throw error;
  }

  return recoverRotationGuard(root, identity, { owned: false, record: readRotationRecord(lock) });
}

function recoverRotationGuard(root, identity, guard) {
  const recovered = join(root, ROTATION_RECOVERED);
  let recovery;
  try { recovery = readRotationRecord(recovered); } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const priorRecovery = recovery && sameRotationRecord(recovery, guard.record);
  const knownDead = priorRecovery || hasLinklessRecovery(root, guard.record);
  if (!knownDead) {
    let dead = false;
    try { process.kill(guard.record.pid, 0); } catch (error) { dead = error?.code === "ESRCH"; }
    if (!dead) {
      if (recovery) {
        throw Object.assign(new Error("shadow recovery identity changed"), { step: "rotation-recovery-conflict" });
      }
      throw new Error("shadow holder is live or its death is unknown");
    }
  }
  // Persist shared participation BEFORE permitting any action or recording
  // recovery. A later reused PID cannot resurrect this exact proven-dead token.
  persistRotationShared(root);
  verifyRotationGuard(root, identity, guard);
  if (!knownDead) {
    if (recovery) {
      publishLinklessRecovery(root, guard.record);
    } else {
      try {
        publishRotationRecord(recovered, guard.record);
      } catch (error) {
        if (error?.code === "ESHADOWLINKUNSUPPORTED" ||
            (error?.code === "EEXIST" && !sameRotationRecord(readRotationRecord(recovered), guard.record))) {
          publishLinklessRecovery(root, guard.record);
        } else if (error?.code !== "EEXIST") {
          throw error;
        }
      }
    }
    syncRotationDirectory(root);
  }
  verifyRotationGuard(root, identity, guard);
  return guard; // Never unlink or replace an observed lock, even after ESRCH.
}

function dedicatedRoot(root, identity) {
  if (!identity || process.env.SPINE_SHADOW_SINGLE_PROCESS !== "1" || !process.env.SPINE_SHADOW_DIR) return false;
  try {
    if (realDirectory(process.env.SPINE_SHADOW_DIR) !== root) return false;
    // Explicitly spelling the normal shared root is not a dedicated-root contract.
    let normal = resolve(defaultShadowDirectory());
    try { normal = realDirectory(normal); } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") return false;
    }
    return normal !== root;
  } catch {
    return false;
  }
}

// A root is explicit at production call sites. Standalone helpers can also find
// an already participating parent; custom callers must pass root when using a
// session directory outside their configured shadowDirectory().
export function shadowRootForDir(dir) {
  const configured = shadowDirectory();
  try {
    const root = realDirectory(configured);
    let path;
    try { path = realDirectory(dir); } catch {
      path = join(realDirectory(dirname(resolve(dir))), basename(dir));
    }
    if (path === root || dirname(path) === root) return configured;
  } catch {}
  if (existsSync(join(dirname(dir), ROTATION_OWNER)) || existsSync(join(dirname(dir), ROTATION_SHARED))) return dirname(dir);
  return dir;
}

function scopedFile(file, root) {
  const path = join(realDirectory(dirname(file)), basename(file));
  const dir = dirname(path);
  return dir === root || dirname(dir) === root ? path : null;
}

function verifyRotationScope() {
  try {
    verifyRotationGuard(rotationScope.root, rotationScope.identity, rotationScope.guard);
  } catch (error) {
    shadowUsage = null;
    throw coordinationError(error);
  }
}

function retireRotationScope() {
  shadowUsage = null;
  rotationScope.exclusive = false;
  touchExclusive(join(rotationScope.root, ROTATION_SHARED));
}

function rememberShadowParent(dir) {
  const identity = directoryIdentity(dir);
  const expected = rotationScope.parents.get(dir);
  if (expected !== undefined && expected !== identity) {
    retireRotationScope();
    throw coordinationError(new Error("shadow session directory identity changed"));
  }
  rotationScope.parents.set(dir, identity);
  if (!identity && rotationScope.exclusive) retireRotationScope();
  return identity;
}

export function isShadowRootOwned() {
  return Boolean(rotationScope?.guard?.owned === true);
}

// Synchronous and reentrant only within this module's current root transaction.
// Different module instances/workers have different random owner tokens and use
// the same filesystem lock, even when they share a PID or a path alias.
export function withShadowRoot(dir, action) {
  let root;
  try { root = realDirectory(dir); } catch (error) { throw coordinationError(error); }
  if (rotationScope) {
    if (rotationScope.root !== root) throw coordinationError(new Error("nested shadow roots"));
    verifyRotationScope();
    return action();
  }
  const shared = join(root, ROTATION_SHARED);
  let identity;
  let guard;
  try {
    identity = directoryIdentity(root);
    guard = acquireRotationGuard(root, identity);
  } catch (error) {
    shadowUsage = null;
    throw coordinationError(error);
  }
  try {
    verifyRotationGuard(root, identity, guard);
    const optedIn = guard.owned && dedicatedRoot(root, identity);
    const owner = join(root, ROTATION_OWNER);
    let token = "";
    let currentOwner;
    try { currentOwner = readRotationOwner(owner); } catch {}
    const ownsCurrent = currentOwner?.pid === process.pid && currentOwner?.id === rotationOwner;
    if (optedIn && !existsSync(shared) && !ownsCurrent) {
      shadowUsage = null;
      if (!claimRotationOwner(owner)) touchExclusive(shared);
    }
    if (existsSync(owner)) {
      try {
        const record = readRotationOwner(owner);
        token = record.pid === process.pid && record.id === rotationOwner ? record.id : "";
      } catch {}
      if (token !== rotationOwner || !optedIn) touchExclusive(shared);
    }
    const exclusive = optedIn && token === rotationOwner && !existsSync(shared);
    if (!exclusive || shadowUsage?.root !== root || shadowUsage?.identity !== identity) shadowUsage = null;
    rotationScope = { root, identity, guard, exclusive, parents: new Map() };
    return action();
  } finally {
    rotationScope = null;
    try {
      releaseRotationGuard(root, identity, guard);
    } catch (error) {
      shadowUsage = null;
      // A transient verification failure must not strand a live owned lock.
      // Retry only with the original handle and the same verification checks.
      if (guard.owned) { try { releaseRotationGuard(root, identity, guard); } catch {} }
      throw coordinationError(error);
    }
  }
}

// Used only after a worker thread has been terminated. The owner token prevents
// a parent from deleting another process's live rotation lock when recovering
// a timed-out worker that shares process.pid with the host.
export function recoverTimedOutShadowWorker(root, owner) {
  // Always unregister the terminated worker from active same-process owners and
  // clear its live-pending registrations so interrupted partial claims and
  // staging pairs recover cleanly across the host and all future workers.
  unregisterActiveShadowWorkerOwner(owner);
  clearOwnerLivePendingBackups(owner);
  try {
    const real = realDirectory(root);
    const lock = join(real, ROTATION_LOCK);
    const record = readRotationRecord(lock);
    if (record.pid !== process.pid || record.id !== owner) return false;
    try { unlinkSync(lock); } catch (error) { if (error?.code !== "ENOENT") return false; }
    const ownerFile = join(real, ROTATION_OWNER);
    try {
      const current = readRotationOwner(ownerFile);
      if (current.pid === process.pid && current.id === owner) unlinkSync(ownerFile);
    } catch (error) {
      if (error?.code !== "ENOENT") return false;
    }
    // Keep the shared fence immutable. It may represent another participant;
    // recovery of this worker must never re-enable an exclusive fast path.
    syncRotationDirectory(real);
    return true;
  } catch {
    return false;
  }
}

export function resetShadowAccessState() {
  cachedSid = "";
  lockedDirs.clear();
  lockedFiles.clear();
  // Test/restart helper only: callers must have no in-flight workers. Keep the
  // same shared buffer so idle worker retirement never creates a new fuse domain.
  Atomics.store(shadowFuseState, 0, 0);
  shadowWarnings.clear();
}

// 记录锁表条目；超过硬上界时按插入序淘汰最旧条目。Map 迭代保持插入序，对已存在
// 键重复 set 不会改变其位置也不增长表，因此每次新插入至多淘汰一条。安全性论证
// 见 MAX_LOCK_ENTRIES 处注释：淘汰只是放弃"免重跑收紧"的记忆，不是解锁。
function rememberLockedEntry(map, key, value) {
  map.set(key, value);
  while (map.size > MAX_LOCK_ENTRIES) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

// rotation/清理删除文件后同步释放其锁表条目，使锁表随分片删除收敛。键与
// accessEntry 的 canonical 规则一致：真实父目录 + 文件名。父目录已消失时算不出
// canonical 键，留待硬上界兜底；对不存在的键 delete 是无害空操作。
function releaseLockedFile(path) {
  try {
    lockedFiles.delete(join(realDirectory(dirname(path)), basename(path)));
  } catch {}
}

export function shadowAccessFused() {
  return Atomics.load(shadowFuseState, 0) !== 0;
}

export function shadowAccessFuseBuffer() {
  return shadowFuseState.buffer;
}

export function attachShadowAccessFuse(buffer) {
  if (!(buffer instanceof SharedArrayBuffer) || buffer.byteLength !== Int32Array.BYTES_PER_ELEMENT) {
    throw new TypeError("spine: invalid shared shadow access fuse");
  }
  const alreadyFused = shadowAccessFused();
  shadowFuseState = new Int32Array(buffer);
  if (alreadyFused) Atomics.store(shadowFuseState, 0, 1);
}

function registerHostModuleOwner(view, ownerToken) {
  if (!ownerToken || typeof ownerToken !== "string") return;
  const hostSet = (globalThis[HOST_OWNERS_SYMBOL] ||= new Set());
  hostSet.add(ownerToken);
  const tag = rawPinBusHashTag(ownerToken);
  if (!tag) return;
  const primary = Atomics.compareExchange(view, 0, 0n, tag);
  if (primary === 0n || primary === tag) return;
  for (let i = 0; i < HOST_OWNERS_SLOTS; i += 1) {
    const cur = Atomics.load(view, HOST_OWNERS_OFFSET + i);
    if (cur === tag) return;
    if (cur === 0n && Atomics.compareExchange(view, HOST_OWNERS_OFFSET + i, 0n, tag) === 0n) return;
  }
  Atomics.add(view, 4, 1n);
}

function trackRawPinBusBuffer(buffer) {
  if (!(buffer instanceof SharedArrayBuffer) || buffer.byteLength !== RAW_PIN_BUS_BYTES) return;
  const list = (globalThis[RAW_PIN_BUS_ALL_SYMBOL] ||= []);
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const cur = list[i].deref();
    if (!cur) list.splice(i, 1);
    else if (cur === buffer) return;
  }
  list.push(new WeakRef(buffer));
}

function clearOwnerTagLivePendingBackups(view, ownerTag) {
  if (!ownerTag) return;
  for (let index = 0; index < LIVE_PENDING_SLOTS; index += 1) {
    const offset = LIVE_PENDING_OFFSET + index * LIVE_PENDING_STRIDE;
    if (Atomics.load(view, offset + 2) !== ownerTag) continue;
    // Only called after the worker is terminated; zero count & pathTag first,
    // then clear ownerTag LAST so no other thread can claim the slot mid-clear.
    Atomics.store(view, offset + 1, 0n);
    Atomics.store(view, offset, 0n);
    Atomics.store(view, offset + 2, 0n);
  }
  for (let index = 0; index < LIVE_PENDING_OVERFLOW_SLOTS; index += 1) {
    const offset = LIVE_PENDING_OVERFLOW_OFFSET + index * LIVE_PENDING_OVERFLOW_STRIDE;
    if (Atomics.load(view, offset) !== ownerTag) continue;
    Atomics.store(view, offset + 1, 0n);
    Atomics.store(view, offset, 0n);
  }
}

function clearActiveWorkerByThreadId(view, tid) {
  if (tid <= 0n) return;
  for (let i = 0; i < ACTIVE_WRITES_SLOTS; i += 1) {
    const offset = ACTIVE_WRITES_OFFSET + i * ACTIVE_WRITES_STRIDE;
    if (Atomics.load(view, offset + 1) !== tid) continue;
    // Worker thread has exited (normal exit or Worker.terminate()): clear tag
    // first, then release ownerTid so no concurrent thread can claim the slot
    // before tag is zeroed.
    Atomics.store(view, offset, 0n);
    Atomics.compareExchange(view, offset + 1, tid, 0n);
  }
  for (let i = 0; i < ACTIVE_WORKERS_SLOTS; i += 1) {
    const offset = ACTIVE_WORKERS_OFFSET + i * ACTIVE_WORKERS_STRIDE;
    if (Atomics.load(view, offset + 1) !== tid) continue;
    const ownerTag = Atomics.load(view, offset);
    // Worker thread has already exited (normal exit OR forced Worker.terminate()):
    // clear its LIVE_PENDING / LIVE_PENDING_OVERFLOW entries BEFORE freeing
    // its ACTIVE_WORKERS slot so terminated standalone workers never strand
    // permanently-live backup registrations on the shared bus.
    if (ownerTag !== 0n) clearOwnerTagLivePendingBackups(view, ownerTag);
    if (Atomics.compareExchange(view, offset + 1, tid, 0n) === tid && ownerTag !== 0n) {
      Atomics.compareExchange(view, offset, ownerTag, 0n);
    }
  }
}

function registerActiveLinklessWrite(writeToken) {
  if (!writeToken || typeof writeToken !== "string") return false;
  const tag = rawPinBusHashTag(writeToken);
  if (!tag) return false;
  // Claim slot via non-zero ownerTid (-1n for main thread, +threadId for
  // workers) BEFORE writing tag, so forced Worker.terminate() at any point
  // always exposes ownerTid to clearActiveWorkerByThreadId.
  const ownerTid = BigInt(threadId > 0 ? threadId : -1);
  for (let i = 0; i < ACTIVE_WRITES_SLOTS; i += 1) {
    const offset = ACTIVE_WRITES_OFFSET + i * ACTIVE_WRITES_STRIDE;
    if (Atomics.load(shadowRawPinBus, offset) === tag) {
      return true;
    }
  }
  for (let i = 0; i < ACTIVE_WRITES_SLOTS; i += 1) {
    const offset = ACTIVE_WRITES_OFFSET + i * ACTIVE_WRITES_STRIDE;
    if (Atomics.load(shadowRawPinBus, offset + 1) === 0n &&
        Atomics.compareExchange(shadowRawPinBus, offset + 1, 0n, ownerTid) === 0n) {
      Atomics.store(shadowRawPinBus, offset, tag);
      return true;
    }
  }
  return false;
}

export function unregisterActiveLinklessWrite(writeToken) {
  if (!writeToken || typeof writeToken !== "string") return;
  const tag = rawPinBusHashTag(writeToken);
  if (!tag) return;
  for (let i = 0; i < ACTIVE_WRITES_SLOTS; i += 1) {
    const offset = ACTIVE_WRITES_OFFSET + i * ACTIVE_WRITES_STRIDE;
    if (Atomics.load(shadowRawPinBus, offset) === tag &&
        Atomics.compareExchange(shadowRawPinBus, offset, tag, 0n) === tag) {
      Atomics.store(shadowRawPinBus, offset + 1, 0n);
    }
  }
}

function isActiveLinklessWrite(writeToken) {
  if (!writeToken || typeof writeToken !== "string") return false;
  const tag = rawPinBusHashTag(writeToken);
  if (!tag) return false;
  for (let i = 0; i < ACTIVE_WRITES_SLOTS; i += 1) {
    const offset = ACTIVE_WRITES_OFFSET + i * ACTIVE_WRITES_STRIDE;
    if (Atomics.load(shadowRawPinBus, offset) === tag) return true;
  }
  return false;
}

function strandedTokenTag(writeToken) {
  const tag = rawPinBusHashTag(writeToken);
  if (!tag) return 0n;
  // Reserve 0n = empty, 1n = busy lock while writing/clearing slot fields.
  return tag === 1n ? 2n : tag;
}

function splitSha256ToBigInts(sha256) {
  return [
    BigInt.asIntN(64, BigInt(`0x${sha256.slice(0, 16)}`)),
    BigInt.asIntN(64, BigInt(`0x${sha256.slice(16, 32)}`)),
    BigInt.asIntN(64, BigInt(`0x${sha256.slice(32, 48)}`)),
    BigInt.asIntN(64, BigInt(`0x${sha256.slice(48, 64)}`)),
  ];
}

function joinBigIntsToSha256(s0, s1, s2, s3) {
  return (
    BigInt.asUintN(64, s0).toString(16).padStart(16, "0") +
    BigInt.asUintN(64, s1).toString(16).padStart(16, "0") +
    BigInt.asUintN(64, s2).toString(16).padStart(16, "0") +
    BigInt.asUintN(64, s3).toString(16).padStart(16, "0")
  );
}

function registerStrandedWxi(writeToken, canonicalFile, inodeIdentity, linklessDigest) {
  if (!writeToken || !canonicalFile || !inodeIdentity) return false;
  if (!linklessDigest || !Number.isInteger(linklessDigest.bytes) || linklessDigest.bytes < 0) return false;
  if (!/^[0-9a-f]{64}$/.test(linklessDigest.sha256 || "")) return false;
  const tokenTag = strandedTokenTag(writeToken);
  const pathInodeTag = rawPinBusHashTag(`${canonicalFile}\0${inodeIdentity}`);
  if (!tokenTag || !pathInodeTag) return false;
  const [s0, s1, s2, s3] = splitSha256ToBigInts(linklessDigest.sha256);
  const bytesBig = BigInt(linklessDigest.bytes);
  // Idempotent: if (tokenTag, pathInodeTag) is already recorded with the same
  // digest, reuse that slot instead of consuming another STRANDED_WXI slot.
  for (let i = 0; i < STRANDED_WXI_SLOTS; i += 1) {
    const offset = STRANDED_WXI_OFFSET + i * STRANDED_WXI_STRIDE;
    if (Atomics.load(shadowRawPinBus, offset) !== tokenTag) continue;
    if (Atomics.load(shadowRawPinBus, offset + 1) === pathInodeTag &&
        Atomics.load(shadowRawPinBus, offset + 2) === bytesBig &&
        Atomics.load(shadowRawPinBus, offset + 3) === s0 &&
        Atomics.load(shadowRawPinBus, offset + 4) === s1 &&
        Atomics.load(shadowRawPinBus, offset + 5) === s2 &&
        Atomics.load(shadowRawPinBus, offset + 6) === s3 &&
        Atomics.load(shadowRawPinBus, offset) === tokenTag) {
      return true;
    }
  }
  for (let i = 0; i < STRANDED_WXI_SLOTS; i += 1) {
    const offset = STRANDED_WXI_OFFSET + i * STRANDED_WXI_STRIDE;
    if (Atomics.load(shadowRawPinBus, offset) === 0n &&
        Atomics.compareExchange(shadowRawPinBus, offset, 0n, 1n) === 0n) {
      Atomics.store(shadowRawPinBus, offset + 1, pathInodeTag);
      Atomics.store(shadowRawPinBus, offset + 2, bytesBig);
      Atomics.store(shadowRawPinBus, offset + 3, s0);
      Atomics.store(shadowRawPinBus, offset + 4, s1);
      Atomics.store(shadowRawPinBus, offset + 5, s2);
      Atomics.store(shadowRawPinBus, offset + 6, s3);
      Atomics.store(shadowRawPinBus, offset, tokenTag);
      return true;
    }
  }
  Atomics.add(shadowRawPinBus, STRANDED_WXI_OVERFLOW_OFFSET, 1n);
  return false;
}

export function lookupStrandedWxi(file, inodeIdentity, deadMarkers = []) {
  const entries = [];
  if (!file || !inodeIdentity || !Array.isArray(deadMarkers) || deadMarkers.length === 0) {
    return { entries, overflowed: false };
  }
  const canonicalFile = canonicalRawPinDir(file);
  const wantPathInodeTag = rawPinBusHashTag(`${canonicalFile}\0${inodeIdentity}`);
  if (!wantPathInodeTag) return { entries, overflowed: false };
  let unmatchedSameProcWx = false;
  for (const m of deadMarkers) {
    if (!m || m.expectedInode !== null || m.pid !== process.pid || !m.token?.startsWith("w")) continue;
    const wantTokenTag = strandedTokenTag(m.token);
    if (!wantTokenTag) continue;
    let matched = false;
    for (let i = 0; i < STRANDED_WXI_SLOTS; i += 1) {
      const offset = STRANDED_WXI_OFFSET + i * STRANDED_WXI_STRIDE;
      if (Atomics.load(shadowRawPinBus, offset) !== wantTokenTag) continue;
      const pTag = Atomics.load(shadowRawPinBus, offset + 1);
      const bVal = Atomics.load(shadowRawPinBus, offset + 2);
      const s0 = Atomics.load(shadowRawPinBus, offset + 3);
      const s1 = Atomics.load(shadowRawPinBus, offset + 4);
      const s2 = Atomics.load(shadowRawPinBus, offset + 5);
      const s3 = Atomics.load(shadowRawPinBus, offset + 6);
      // Re-verify tokenTag after reading fields to guarantee a consistent snapshot.
      if (Atomics.load(shadowRawPinBus, offset) !== wantTokenTag) continue;
      if (pTag !== wantPathInodeTag) continue;
      const expectedBytes = Number(bVal);
      if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 0) continue;
      entries.push({
        expectedInode: inodeIdentity,
        expectedBytes,
        expectedSha256: joinBigIntsToSha256(s0, s1, s2, s3),
      });
      matched = true;
    }
    if (!matched) unmatchedSameProcWx = true;
  }
  const overflowed = unmatchedSameProcWx && Atomics.load(shadowRawPinBus, STRANDED_WXI_OVERFLOW_OFFSET) > 0n;
  return { entries, overflowed };
}

export function clearStrandedWxi(deadMarkers = []) {
  if (!Array.isArray(deadMarkers) || deadMarkers.length === 0) return;
  for (const m of deadMarkers) {
    if (!m || m.pid !== process.pid || !m.token?.startsWith("w")) continue;
    const wantTokenTag = strandedTokenTag(m.token);
    if (!wantTokenTag) continue;
    for (let i = 0; i < STRANDED_WXI_SLOTS; i += 1) {
      const offset = STRANDED_WXI_OFFSET + i * STRANDED_WXI_STRIDE;
      if (Atomics.load(shadowRawPinBus, offset) === wantTokenTag &&
          Atomics.compareExchange(shadowRawPinBus, offset, wantTokenTag, 1n) === wantTokenTag) {
        Atomics.store(shadowRawPinBus, offset + 1, 0n);
        Atomics.store(shadowRawPinBus, offset + 2, 0n);
        Atomics.store(shadowRawPinBus, offset + 3, 0n);
        Atomics.store(shadowRawPinBus, offset + 4, 0n);
        Atomics.store(shadowRawPinBus, offset + 5, 0n);
        Atomics.store(shadowRawPinBus, offset + 6, 0n);
        Atomics.store(shadowRawPinBus, offset, 0n);
      }
    }
  }
}

function clearStrandedWxiByPathInode(file, inodeIdentity) {
  if (!file || !inodeIdentity) return;
  const wantPathInodeTag = rawPinBusHashTag(`${canonicalRawPinDir(file)}\0${inodeIdentity}`);
  if (!wantPathInodeTag) return;
  for (let i = 0; i < STRANDED_WXI_SLOTS; i += 1) {
    const offset = STRANDED_WXI_OFFSET + i * STRANDED_WXI_STRIDE;
    const curTag = Atomics.load(shadowRawPinBus, offset);
    if (curTag === 0n || curTag === 1n) continue;
    if (Atomics.load(shadowRawPinBus, offset + 1) !== wantPathInodeTag) continue;
    if (Atomics.compareExchange(shadowRawPinBus, offset, curTag, 1n) === curTag) {
      if (Atomics.load(shadowRawPinBus, offset + 1) === wantPathInodeTag) {
        Atomics.store(shadowRawPinBus, offset + 1, 0n);
        Atomics.store(shadowRawPinBus, offset + 2, 0n);
        Atomics.store(shadowRawPinBus, offset + 3, 0n);
        Atomics.store(shadowRawPinBus, offset + 4, 0n);
        Atomics.store(shadowRawPinBus, offset + 5, 0n);
        Atomics.store(shadowRawPinBus, offset + 6, 0n);
        Atomics.store(shadowRawPinBus, offset, 0n);
      } else {
        Atomics.store(shadowRawPinBus, offset, curTag);
      }
    }
  }
}

function installWorkerExitHook() {
  if (globalThis[WORKER_HOOK_SYMBOL]) return;
  globalThis[WORKER_HOOK_SYMBOL] = true;
  process.on("worker", (worker) => {
    const tid = BigInt(worker?.threadId || 0);
    if (tid <= 0n) return;
    worker.once("exit", () => {
      const seen = new Set();
      const primary = globalThis[RAW_PIN_BUS_SYMBOL];
      if (primary instanceof SharedArrayBuffer && primary.byteLength === RAW_PIN_BUS_BYTES) {
        seen.add(primary);
        clearActiveWorkerByThreadId(new BigInt64Array(primary), tid);
      }
      const list = globalThis[RAW_PIN_BUS_ALL_SYMBOL];
      if (Array.isArray(list)) {
        for (let i = list.length - 1; i >= 0; i -= 1) {
          const buf = list[i].deref();
          if (!buf) { list.splice(i, 1); continue; }
          if (seen.has(buf)) continue;
          seen.add(buf);
          clearActiveWorkerByThreadId(new BigInt64Array(buf), tid);
        }
      }
    });
  });
}

function registerStandaloneWorkerOwner(view, ownerToken) {
  if (isMainThread || /^[0-9a-f]{48}$/.test(workerData?.spineOwner || "")) return;
  if (!ownerToken || typeof ownerToken !== "string") return;
  const tag = rawPinBusHashTag(ownerToken);
  if (!tag) return;
  const tid = BigInt(threadId > 0 ? threadId : 0);
  let inserted = false;
  for (let i = 0; i < ACTIVE_WORKERS_SLOTS; i += 1) {
    const offset = ACTIVE_WORKERS_OFFSET + i * ACTIVE_WORKERS_STRIDE;
    const cur = Atomics.load(view, offset);
    if (cur === tag) {
      if (tid > 0n) Atomics.store(view, offset + 1, tid);
      inserted = true;
      break;
    }
    if (cur === 0n && Atomics.compareExchange(view, offset, 0n, tag) === 0n) {
      Atomics.store(view, offset + 1, tid);
      inserted = true;
      break;
    }
  }
  if (!inserted) {
    throw Object.assign(new Error("spine: active shadow worker registry is saturated"), { code: "ESHADOWBUSY" });
  }
  activeWorkerOwners.add(ownerToken);
  if (!standaloneWorkerExitHooked) {
    standaloneWorkerExitHooked = true;
    process.once("exit", () => unregisterActiveShadowWorkerOwner(rotationOwner));
  }
}

function initShadowRawPinBus() {
  installWorkerExitHook();
  const publishEnvBus = (buf) => {
    trackRawPinBusBuffer(buf);
    try { setEnvironmentData(RAW_PIN_BUS_ENV_KEY, buf); } catch {}
  };
  if (workerData?.rawPinBus instanceof SharedArrayBuffer && workerData.rawPinBus.byteLength === RAW_PIN_BUS_BYTES) {
    const view = new BigInt64Array(workerData.rawPinBus);
    globalThis[RAW_PIN_BUS_SYMBOL] = workerData.rawPinBus;
    publishEnvBus(workerData.rawPinBus);
    registerStandaloneWorkerOwner(view, rotationOwner);
    return view;
  }
  if (!isMainThread) {
    let inherited = null;
    try { inherited = getEnvironmentData(RAW_PIN_BUS_ENV_KEY); } catch {}
    if (inherited instanceof SharedArrayBuffer && inherited.byteLength === RAW_PIN_BUS_BYTES) {
      const view = new BigInt64Array(inherited);
      globalThis[RAW_PIN_BUS_SYMBOL] = inherited;
      publishEnvBus(inherited);
      registerStandaloneWorkerOwner(view, rotationOwner);
      return view;
    }
  }
  const existing = globalThis[RAW_PIN_BUS_SYMBOL];
  if (existing instanceof SharedArrayBuffer && existing.byteLength === RAW_PIN_BUS_BYTES) {
    const view = new BigInt64Array(existing);
    publishEnvBus(existing);
    if (isMainThread && !workerData?.spineOwner) registerHostModuleOwner(view, rotationOwner);
    else registerStandaloneWorkerOwner(view, rotationOwner);
    return view;
  }
  const buffer = new SharedArrayBuffer(RAW_PIN_BUS_BYTES);
  const view = new BigInt64Array(buffer);
  if (isMainThread && !workerData?.spineOwner) registerHostModuleOwner(view, rotationOwner);
  else registerStandaloneWorkerOwner(view, rotationOwner);
  const id = randomBytes(8).readBigInt64BE(0);
  Atomics.store(view, 1, id === 0n ? 1n : id);
  globalThis[RAW_PIN_BUS_SYMBOL] = buffer;
  publishEnvBus(buffer);
  return view;
}

let shadowRawPinBus = initShadowRawPinBus();

export function shadowRawPinBusBuffer() {
  return shadowRawPinBus.buffer;
}

export function attachShadowRawPinBus(buffer) {
  if (!(buffer instanceof SharedArrayBuffer) || buffer.byteLength !== RAW_PIN_BUS_BYTES) {
    throw new TypeError("spine: invalid shared shadow raw pin bus");
  }
  shadowRawPinBus = new BigInt64Array(buffer);
  globalThis[RAW_PIN_BUS_SYMBOL] = buffer;
  trackRawPinBusBuffer(buffer);
  try { setEnvironmentData(RAW_PIN_BUS_ENV_KEY, buffer); } catch {}
  registerStandaloneWorkerOwner(shadowRawPinBus, rotationOwner);
}

export function registerSelfWorkerOwner() {
  registerStandaloneWorkerOwner(shadowRawPinBus, rotationOwner);
}

export function unregisterSelfWorkerOwner() {
  unregisterActiveShadowWorkerOwner(rotationOwner);
}

export function shadowRawPinBusId() {
  return BigInt.asUintN(64, Atomics.load(shadowRawPinBus, 1)).toString(16).padStart(16, "0");
}

function canonicalRawPinDir(dir) {
  const resolved = resolve(String(dir || ""));
  try { return realDirectory(resolved); } catch {}
  const tail = [];
  let cur = resolved;
  while (true) {
    const parent = dirname(cur);
    if (parent === cur) return resolved;
    tail.unshift(basename(cur));
    cur = parent;
    try { return join(realDirectory(cur), ...tail); } catch {}
  }
}

function rawPinBusHashTag(text) {
  const digest = createHash("sha256").update(text).digest();
  const tag = digest.readBigInt64BE(0);
  return tag === 0n || tag === -1n ? 1n : tag;
}

function rawPinBusDirTag(dir) {
  return rawPinBusHashTag(canonicalRawPinDir(dir));
}

function backupFileNameTag(fileName) {
  const name = basename(String(fileName || ""));
  if (!PLUGIN_NAME.test(name)) return 0n;
  if (RAW_PIN_FILE_RE.test(name)) {
    const id = BigInt.asIntN(64, BigInt(`0x${name.slice(4, 20)}`));
    return id === 0n ? 1n : id;
  }
  return rawPinBusHashTag(name);
}

function rawPinBusSlot(dir, create = false) {
  // Wait-free/lock-free insert-only linear probing: no -1n lock state that
  // could strand on worker termination, no eviction losing rollback tracking,
  // and no possibility of duplicate tags across two slots.
  const tag = rawPinBusDirTag(dir);
  const start = Number(BigInt.asUintN(64, tag) % BigInt(RAW_PIN_BUS_SLOTS));
  for (let step = 0; step < RAW_PIN_BUS_SLOTS; step += 1) {
    const index = (start + step) % RAW_PIN_BUS_SLOTS;
    const offset = RAW_PIN_BUS_HEADER + index * RAW_PIN_BUS_STRIDE;
    const current = Atomics.load(shadowRawPinBus, offset);
    if (current === tag) return offset;
    if (current === 0n) {
      if (!create) return -1;
      const prev = Atomics.compareExchange(shadowRawPinBus, offset, 0n, tag);
      if (prev === 0n || prev === tag) return offset;
    }
  }
  return -1;
}

export function bumpSessionRawPinEpoch() {
  return Number(Atomics.add(shadowRawPinBus, 3, 1n) + 1n);
}

export function readSessionRawPinEpoch() {
  return Number(Atomics.load(shadowRawPinBus, 3));
}

export function readRawPinRingCursor() {
  return Number(Atomics.load(shadowRawPinBus, 2));
}

export function noteTouchedSessionRaw(dir, fileName) {
  const fileTag = backupFileNameTag(fileName);
  if (fileTag === 0n) return 0;
  const dirTag = rawPinBusDirTag(dir);
  const slotSeq = Atomics.add(shadowRawPinBus, 2, 1n) + 1n;
  const index = Number((slotSeq - 1n) % BigInt(RAW_PIN_RING_SIZE));
  const offset = RAW_PIN_RING_OFFSET + index * RAW_PIN_RING_STRIDE;
  Atomics.store(shadowRawPinBus, offset + 1, dirTag);
  Atomics.store(shadowRawPinBus, offset + 2, fileTag);
  Atomics.store(shadowRawPinBus, offset, slotSeq);
  return Number(slotSeq);
}

function isBackupTouchedSinceCursor(dir, fileName, dispatchCursor, busId) {
  if (!Number.isSafeInteger(dispatchCursor) || dispatchCursor < 0) return false;
  if (typeof busId === "string" && busId && busId !== shadowRawPinBusId()) return false;
  const current = Atomics.load(shadowRawPinBus, 2);
  const start = BigInt(dispatchCursor);
  if (current <= start) return false;
  if (current - start >= BigInt(RAW_PIN_RING_SIZE)) return true;
  const dirTag = rawPinBusDirTag(dir);
  const fileTag = backupFileNameTag(fileName);
  if (fileTag === 0n) return true;
  for (let seq = start + 1n; seq <= current; seq += 1n) {
    const index = Number((seq - 1n) % BigInt(RAW_PIN_RING_SIZE));
    const offset = RAW_PIN_RING_OFFSET + index * RAW_PIN_RING_STRIDE;
    const published = Atomics.load(shadowRawPinBus, offset);
    if (published !== seq) return true; // Concurrent write still in flight -> fail closed.
    const entryDir = Atomics.load(shadowRawPinBus, offset + 1);
    const entryTag = Atomics.load(shadowRawPinBus, offset + 2);
    if (entryDir === dirTag && entryTag === fileTag) return true;
  }
  return false;
}

function selfLivePendingOwnerTag() {
  return rawPinBusHashTag(rotationOwner);
}

export function registerActiveShadowWorkerOwner(ownerToken, workerThreadId = 0) {
  if (!ownerToken || typeof ownerToken !== "string") return false;
  const tag = rawPinBusHashTag(ownerToken);
  if (!tag) return false;
  const tid = BigInt(Number.isSafeInteger(workerThreadId) && workerThreadId > 0 ? workerThreadId : 0);
  for (let i = 0; i < ACTIVE_WORKERS_SLOTS; i += 1) {
    const offset = ACTIVE_WORKERS_OFFSET + i * ACTIVE_WORKERS_STRIDE;
    const cur = Atomics.load(shadowRawPinBus, offset);
    if (cur === tag) {
      if (tid > 0n) Atomics.store(shadowRawPinBus, offset + 1, tid);
      activeWorkerOwners.add(ownerToken);
      return true;
    }
    if (cur === 0n && Atomics.compareExchange(shadowRawPinBus, offset, 0n, tag) === 0n) {
      Atomics.store(shadowRawPinBus, offset + 1, tid);
      activeWorkerOwners.add(ownerToken);
      return true;
    }
  }
  return false;
}

export function unregisterActiveShadowWorkerOwner(ownerToken) {
  if (!ownerToken || typeof ownerToken !== "string") return;
  activeWorkerOwners.delete(ownerToken);
  const tag = rawPinBusHashTag(ownerToken);
  if (!tag) return;
  for (let i = 0; i < ACTIVE_WORKERS_SLOTS; i += 1) {
    const offset = ACTIVE_WORKERS_OFFSET + i * ACTIVE_WORKERS_STRIDE;
    if (Atomics.load(shadowRawPinBus, offset) === tag) {
      Atomics.store(shadowRawPinBus, offset + 1, 0n);
      Atomics.compareExchange(shadowRawPinBus, offset, tag, 0n);
    }
  }
}

function isActiveSameProcessOwner(ownerToken) {
  if (!ownerToken || typeof ownerToken !== "string") return false;
  if (ownerToken === rotationOwner || activeWorkerOwners.has(ownerToken)) return true;
  if (globalThis[HOST_OWNERS_SYMBOL]?.has(ownerToken)) return true;
  const tag = rawPinBusHashTag(ownerToken);
  if (!tag) return false;
  if (Atomics.load(shadowRawPinBus, 0) === tag) return true;
  for (let i = 0; i < HOST_OWNERS_SLOTS; i += 1) {
    if (Atomics.load(shadowRawPinBus, HOST_OWNERS_OFFSET + i) === tag) return true;
  }
  for (let i = 0; i < ACTIVE_WORKERS_SLOTS; i += 1) {
    const offset = ACTIVE_WORKERS_OFFSET + i * ACTIVE_WORKERS_STRIDE;
    if (Atomics.load(shadowRawPinBus, offset) === tag) return true;
  }
  // If >65 distinct host module instances overflowed HOST_OWNERS_SLOTS, fail
  // closed so a worker never mistakes a live host module instance for dead.
  if (Atomics.load(shadowRawPinBus, 4) > 0n) return true;
  return false;
}

function clearOwnerLivePendingBackups(ownerToken) {
  if (typeof ownerToken !== "string" || !ownerToken) return;
  clearOwnerTagLivePendingBackups(shadowRawPinBus, rawPinBusHashTag(ownerToken));
}

function registerLivePendingOverflow(ownerTag) {
  const start = Number(BigInt.asUintN(64, ownerTag) % BigInt(LIVE_PENDING_OVERFLOW_SLOTS));
  for (let attempt = 0; attempt < 4; attempt += 1) {
    for (let step = 0; step < LIVE_PENDING_OVERFLOW_SLOTS; step += 1) {
      const index = (start + step) % LIVE_PENDING_OVERFLOW_SLOTS;
      const offset = LIVE_PENDING_OVERFLOW_OFFSET + index * LIVE_PENDING_OVERFLOW_STRIDE;
      if (Atomics.load(shadowRawPinBus, offset) !== ownerTag) continue;
      const count = Atomics.load(shadowRawPinBus, offset + 1);
      if (count > 0n && Atomics.compareExchange(shadowRawPinBus, offset + 1, count, count + 1n) === count) {
        return true;
      }
    }
    for (let step = 0; step < LIVE_PENDING_OVERFLOW_SLOTS; step += 1) {
      const index = (start + step) % LIVE_PENDING_OVERFLOW_SLOTS;
      const offset = LIVE_PENDING_OVERFLOW_OFFSET + index * LIVE_PENDING_OVERFLOW_STRIDE;
      if (Atomics.load(shadowRawPinBus, offset) !== 0n) continue;
      // Claim ownership by stamping ownerTag FIRST (no ownerless -1n state).
      if (Atomics.compareExchange(shadowRawPinBus, offset, 0n, ownerTag) === 0n) {
        Atomics.store(shadowRawPinBus, offset + 1, 1n);
        return true;
      }
    }
  }
  // Never spill into an untagged global counter that worker timeout recovery
  // cannot clear or another owner could decrement: fail closed instead.
  return false;
}

function unregisterLivePendingOverflow(ownerTag) {
  const start = Number(BigInt.asUintN(64, ownerTag) % BigInt(LIVE_PENDING_OVERFLOW_SLOTS));
  for (let step = 0; step < LIVE_PENDING_OVERFLOW_SLOTS; step += 1) {
    const index = (start + step) % LIVE_PENDING_OVERFLOW_SLOTS;
    const offset = LIVE_PENDING_OVERFLOW_OFFSET + index * LIVE_PENDING_OVERFLOW_STRIDE;
    if (Atomics.load(shadowRawPinBus, offset) !== ownerTag) continue;
    while (true) {
      const count = Atomics.load(shadowRawPinBus, offset + 1);
      if (count <= 0n) break;
      if (Atomics.load(shadowRawPinBus, offset) !== ownerTag) break;
      if (count > 1n) {
        if (Atomics.compareExchange(shadowRawPinBus, offset + 1, count, count - 1n) === count) return true;
        continue;
      }
      if (Atomics.compareExchange(shadowRawPinBus, offset + 1, 1n, 0n) === 1n) {
        Atomics.store(shadowRawPinBus, offset, 0n);
        return true;
      }
    }
  }
  return false;
}

function hasLivePendingOverflow() {
  for (let index = 0; index < LIVE_PENDING_OVERFLOW_SLOTS; index += 1) {
    const offset = LIVE_PENDING_OVERFLOW_OFFSET + index * LIVE_PENDING_OVERFLOW_STRIDE;
    if (Atomics.load(shadowRawPinBus, offset + 1) > 0n) return true;
  }
  return false;
}

export function registerLivePendingBackup(backupPath) {
  if (!backupPath) return false;
  const tag = rawPinBusHashTag(canonicalRawPinDir(backupPath));
  const ownerTag = selfLivePendingOwnerTag();
  const start = Number(BigInt.asUintN(64, tag) % BigInt(LIVE_PENDING_SLOTS));
  for (let attempt = 0; attempt < 4; attempt += 1) {
    for (let step = 0; step < LIVE_PENDING_SLOTS; step += 1) {
      const index = (start + step) % LIVE_PENDING_SLOTS;
      const offset = LIVE_PENDING_OFFSET + index * LIVE_PENDING_STRIDE;
      if (Atomics.load(shadowRawPinBus, offset + 2) !== ownerTag || Atomics.load(shadowRawPinBus, offset) !== tag) continue;
      const count = Atomics.load(shadowRawPinBus, offset + 1);
      if (count > 0n && Atomics.compareExchange(shadowRawPinBus, offset + 1, count, count + 1n) === count) {
        return true;
      }
    }
    for (let step = 0; step < LIVE_PENDING_SLOTS; step += 1) {
      const index = (start + step) % LIVE_PENDING_SLOTS;
      const offset = LIVE_PENDING_OFFSET + index * LIVE_PENDING_STRIDE;
      if (Atomics.load(shadowRawPinBus, offset + 2) !== 0n) continue;
      // Claim ownership by stamping ownerTag FIRST (no ownerless -1n state).
      if (Atomics.compareExchange(shadowRawPinBus, offset + 2, 0n, ownerTag) === 0n) {
        Atomics.store(shadowRawPinBus, offset, tag);
        Atomics.store(shadowRawPinBus, offset + 1, 1n);
        return true;
      }
    }
  }
  // Table saturated: track per-owner overflow count so worker recovery can
  // still reclaim a terminated worker's overflowed registrations cleanly.
  return registerLivePendingOverflow(ownerTag);
}

export function unregisterLivePendingBackup(backupPath) {
  if (!backupPath) return false;
  const tag = rawPinBusHashTag(canonicalRawPinDir(backupPath));
  const ownerTag = selfLivePendingOwnerTag();
  const start = Number(BigInt.asUintN(64, tag) % BigInt(LIVE_PENDING_SLOTS));
  for (let step = 0; step < LIVE_PENDING_SLOTS; step += 1) {
    const index = (start + step) % LIVE_PENDING_SLOTS;
    const offset = LIVE_PENDING_OFFSET + index * LIVE_PENDING_STRIDE;
    if (Atomics.load(shadowRawPinBus, offset + 2) !== ownerTag || Atomics.load(shadowRawPinBus, offset) !== tag) continue;
    while (true) {
      const count = Atomics.load(shadowRawPinBus, offset + 1);
      if (count <= 0n) break;
      if (Atomics.load(shadowRawPinBus, offset + 2) !== ownerTag || Atomics.load(shadowRawPinBus, offset) !== tag) break;
      if (count > 1n) {
        if (Atomics.compareExchange(shadowRawPinBus, offset + 1, count, count - 1n) === count) return true;
        continue;
      }
      if (Atomics.compareExchange(shadowRawPinBus, offset + 1, 1n, 0n) === 1n) {
        Atomics.store(shadowRawPinBus, offset, 0n);
        Atomics.store(shadowRawPinBus, offset + 2, 0n);
        return true;
      }
    }
  }
  return unregisterLivePendingOverflow(ownerTag);
}

export function isLiveInProcessPendingBackup(backupPath) {
  if (!backupPath) return false;
  if (hasLivePendingOverflow()) return true;
  const tag = rawPinBusHashTag(canonicalRawPinDir(backupPath));
  const start = Number(BigInt.asUintN(64, tag) % BigInt(LIVE_PENDING_SLOTS));
  for (let step = 0; step < LIVE_PENDING_SLOTS; step += 1) {
    const index = (start + step) % LIVE_PENDING_SLOTS;
    const offset = LIVE_PENDING_OFFSET + index * LIVE_PENDING_STRIDE;
    const c1 = Atomics.load(shadowRawPinBus, offset + 1);
    if (c1 <= 0n) continue;
    const current = Atomics.load(shadowRawPinBus, offset);
    const c2 = Atomics.load(shadowRawPinBus, offset + 1);
    if (current === tag && c2 > 0n) return true;
  }
  return false;
}

function rawPinBusDirSketchOffsets(canonDir) {
  const digest = createHash("sha256").update(canonDir).digest();
  const h0 = Number(digest.readBigUInt64BE(8) % BigInt(RAW_PIN_SKETCH_WIDTH));
  const h1 = Number(digest.readBigUInt64BE(16) % BigInt(RAW_PIN_SKETCH_WIDTH));
  return [RAW_PIN_SKETCH_OFFSET + h0, RAW_PIN_SKETCH_OFFSET + RAW_PIN_SKETCH_WIDTH + h1];
}

function atomicMaxBigInt64(view, offset, target) {
  while (true) {
    const prev = Atomics.load(view, offset);
    if (prev >= target) return;
    if (Atomics.compareExchange(view, offset, prev, target) === prev) return;
  }
}

function readObservedRawPinSeqInBus(canonDir) {
  const offset = rawPinBusSlot(canonDir, false);
  if (offset >= 0) return Number(Atomics.load(shadowRawPinBus, offset + 1));
  const [s0, s1] = rawPinBusDirSketchOffsets(canonDir);
  const v0 = Number(Atomics.load(shadowRawPinBus, s0));
  const v1 = Number(Atomics.load(shadowRawPinBus, s1));
  return v0 < v1 ? v0 : v1;
}

function readExactObservedRawPinSeq(dir) {
  // Sequence allocation MUST consume only exact per-session observations,
  // never the approximate Count-Min Sketch (otherwise unrelated MAX_SAFE_INTEGER
  // sessions colliding in the sketch could block a fresh session's first pin).
  const canonDir = canonicalRawPinDir(dir);
  const local = localObservedRawPinSeq.get(canonDir) || 0;
  const offset = rawPinBusSlot(canonDir, false);
  const tabSeq = offset >= 0 ? Number(Atomics.load(shadowRawPinBus, offset + 1)) : 0;
  return tabSeq > local ? tabSeq : local;
}

function noteObservedRawPinSeq(dir, seq) {
  if (!Number.isSafeInteger(seq) || seq <= 0) return;
  const canonDir = canonicalRawPinDir(dir);
  const prevLocal = localObservedRawPinSeq.get(canonDir) || 0;
  if (seq > prevLocal) localObservedRawPinSeq.set(canonDir, seq);
  const target = BigInt(seq);
  const offset = rawPinBusSlot(canonDir, true);
  if (offset >= 0) {
    atomicMaxBigInt64(shadowRawPinBus, offset + 1, target);
    return;
  }
  // Main 4,096-slot exact table is full: update the 2-row Count-Min Max-Sketch
  // monotonically via lock-free atomicMax. Concurrent observations of any
  // session are idempotent and can never evict another session's high-water mark.
  const [s0, s1] = rawPinBusDirSketchOffsets(canonDir);
  atomicMaxBigInt64(shadowRawPinBus, s0, target);
  atomicMaxBigInt64(shadowRawPinBus, s1, target);
}

function readObservedRawPinSeq(dir) {
  const canonDir = canonicalRawPinDir(dir);
  const local = localObservedRawPinSeq.get(canonDir) || 0;
  const busSeq = readObservedRawPinSeqInBus(canonDir);
  return busSeq > local ? busSeq : local;
}

function isTransientShadowIoError(error) {
  if (!error || error.__shadowAclExecFailed || error.status != null || error.signal != null) return false;
  if (["EAGAIN", "EBUSY", "EINTR", "EIO"].includes(error.code)) return true;
  return error.code === "ESHADOWACCESS" ? isTransientShadowIoError(error.cause) : false;
}

function tripFuse() {
  Atomics.store(shadowFuseState, 0, 1);
}

function envValue(env, name) {
  if (!env) return "";
  const found = Object.keys(env).find((key) => key.toLowerCase() === name.toLowerCase());
  return found ? String(env[found] ?? "").trim() : "";
}

export function windowsSystemRoot(env = process.env) {
  const systemRoot = envValue(env, "SystemRoot");
  const windir = envValue(env, "windir");
  const root = (DRIVE_ROOT.test(systemRoot) ? systemRoot : "") || (DRIVE_ROOT.test(windir) ? windir : "");
  return root.replace(/[\\/]+$/, "");
}

export function win32Tool(name, env = process.env) {
  const root = windowsSystemRoot(env);
  if (!root) {
    const error = new Error("spine: Windows system root is not a drive path");
    error.code = "ESHADOWACCESS";
    throw error;
  }
  return win32.join(root, "System32", name);
}

function accessIdentity(info) {
  if (info.ino <= 0n) return "";
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

function accessEntry(path, kind) {
  const absolute = resolve(path);
  // Directory aliases are supported, but cached aliases must keep pointing to
  // the same object. Never follow a final file symlink or chmod a hard link.
  const canonical = kind === "dir" ? realDirectory(absolute) : join(realDirectory(dirname(absolute)), basename(absolute));
  const info = lstatSync(canonical, { bigint: true });
  if (kind === "dir" ? !info.isDirectory() : !info.isFile() || info.nlink !== 1n) {
    throw new Error("spine: unsupported shadow permission target");
  }
  return { absolute, canonical, identity: accessIdentity(info), mode: info.mode };
}

function sameAccessEntry(left, right) {
  return left.canonical === right.canonical && left.identity && left.identity === right.identity;
}

function lockedDirectory(entry) {
  const previous = lockedDirs.get(entry.absolute) ?? lockedDirs.get(entry.canonical);
  if (!previous) return false;
  if (!sameAccessEntry(previous, entry)) throw new Error("spine: shadow permission directory identity changed");
  rememberLockedEntry(lockedDirs, entry.absolute, previous);
  return true;
}

export function shadowDirLocked(path) {
  return lockedDirectory(accessEntry(path, "dir"));
}

export function noteShadowWarning(logger, error) {
  const code = error?.code || "ESHADOWACCESS";
  const step = error?.step || error?.cause?.step || "";
  const separateReason = step === "rotation-recovery-conflict" || step === "dir-mode" || step === "file-mode";
  const key = separateReason ? `${code}:${step}` : code;
  if (shadowWarnings.has(key)) return;
  shadowWarnings.add(key);
  const status = error?.cause?.status ?? error?.status;
  const where = step ? ` ${step}` : "";
  const exit = status == null ? "" : ` exit ${status}`;
  logger?.warn?.(`spine: shadow permission failed ${code}${where}${exit}`);
}
const SESSION_MARK = /^# spine-session (\S+)/;

export function isPluginShadowName(name) {
  return name === "spine-decisions.jsonl" || HYBRID_NAME.test(name) || PLUGIN_NAME.test(name);
}

export function sanitizeSessionKey(key) {
  const safe = String(key || "default").replace(/[^A-Za-z0-9_-]/g, "");
  return safe || "default";
}

export function sessionDir(root, key) {
  return join(root, sanitizeSessionKey(key));
}

function ownerPid(dir) {
  try {
    const text = readFileSync(join(dir, "owner"), "utf8").trim();
    const pid = Number(text);
    return /^[1-9]\d*$/.test(text) && Number.isSafeInteger(pid) ? pid : null;
  } catch (error) {
    return error?.code === "ENOENT" ? 0 : null;
  }
}

export function isLiveOtherSessionOwner(dir, alive = processAlive) {
  const owner = ownerPid(dir);
  // Fail closed on an unreadable or 0-byte in-flight owner file (owner === null).
  if (owner === null) return true;
  if (owner <= 0 || owner === process.pid) return false;
  try {
    return alive(owner) !== false;
  } catch {
    return true;
  }
}

function pathDefinitelyAbsent(path) {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return error?.code === "ENOENT" || error?.code === "ENOTDIR";
  }
}

function readStrictProcessToken(file) {
  try {
    const text = readFileSync(file, "utf8");
    // Require the full 48-hex token (optional trailing newline for upgrade
    // compatibility with prior complete "<pid>:<48-hex>" claims) so a partial
    // numeric linkless prefix can never parse as a shorter dead PID.
    const match = /^([1-9]\d*):([0-9a-f]{48})\n?$/.exec(text);
    if (!match) return null;
    const pid = Number(match[1]);
    return Number.isSafeInteger(pid) ? { pid, token: match[2] } : null;
  } catch {
    return null;
  }
}

export function shadowDescriptorIdentity(fd) {
  try {
    const opened = fstatSync(fd, { bigint: true });
    return opened.isFile() ? accessIdentity(opened) : "";
  } catch {
    return "";
  }
}

function probeHardlinkSupport(dir) {
  const probe1 = join(dir, `.spine-hl-probe-${randomBytes(8).toString("hex")}.tmp`);
  const probe2 = join(dir, `.spine-hl-probe-${randomBytes(8).toString("hex")}.tmp`);
  let fd;
  let created1 = false;
  let created2 = false;
  try {
    fd = openSync(probe1, "wx", 0o600);
    created1 = true;
    closeSync(fd);
    fd = undefined;
    try {
      linkSync(probe1, probe2);
      created2 = true;
      return "supported";
    } catch (error) {
      return LINK_UNSUPPORTED_CODES.has(error?.code) ? "unsupported" : "error";
    }
  } catch {
    return "error";
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
    if (created2) { try { unlinkSync(probe2); } catch {} }
    if (created1) { try { unlinkSync(probe1); } catch {} }
  }
}

export function dirSupportsHardlinks(dir) {
  return probeHardlinkSupport(dir) === "supported";
}

export function inspectLinklessMarkers(dir, file, alive = processAlive) {
  const base = basename(file);
  const wxiPrefix = `${base}.wxi-`;
  const prefix = `${base}.wx-`;
  const legacyName = `${base}.wx`;
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return { state: "live", deadMarkers: [] };
  }
  const samePidTokenLive = (token) => (token.startsWith("w")
    ? isActiveLinklessWrite(token)
    : isActiveSameProcessOwner(token));
  const deadMarkers = [];
  for (const name of names) {
    if (name.startsWith(wxiPrefix)) {
      const markerPath = join(dir, name);
      const rest = name.slice(wxiPrefix.length);
      const match = /^([1-9]\d*)-(w?[0-9a-f]{48})-([0-9a-f]{1,16})-([0-9a-f]{1,16})-([0-9a-f]{1,16})-(\d+)-([0-9a-f]{64})-[0-9a-f]{8}$/.exec(rest);
      if (!match) return { state: "live", deadMarkers: [] };
      const pid = Number(match[1]);
      const token = match[2];
      const expectedBytes = Number(match[6]);
      const expectedSha256 = match[7];
      if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(expectedBytes)) {
        return { state: "live", deadMarkers: [] };
      }
      if (pid === process.pid) {
        if (samePidTokenLive(token)) return { state: "live", deadMarkers: [] };
      } else {
        let isAlive = true;
        try { isAlive = alive(pid) !== false; } catch { isAlive = true; }
        if (isAlive) return { state: "live", deadMarkers: [] };
      }
      const expectedInode = `${BigInt(`0x${match[3]}`)}:${BigInt(`0x${match[4]}`)}:${BigInt(`0x${match[5]}`)}`;
      const identity = shadowFileIdentity(markerPath);
      if (identity) {
        deadMarkers.push({ path: markerPath, identity, pid, token, expectedInode, expectedBytes, expectedSha256 });
      } else if (!pathDefinitelyAbsent(markerPath)) {
        // Marker still exists on disk (transient lstat error, nlink > 1, or
        // non-regular): fail closed instead of silently dropping it.
        return { state: "live", deadMarkers: [] };
      }
    } else if (name.startsWith(prefix)) {
      const markerPath = join(dir, name);
      const rest = name.slice(prefix.length);
      // Pre-open .wx-* markers (and legacy pre-open digest markers) do not
      // prove destination inode ownership, so expectedInode stays null and
      // they NEVER authorize strictPrefix replacement.
      const digestMatch = /^([1-9]\d*)-(w?[0-9a-f]{48})-(\d+)-([0-9a-f]{64})-[0-9a-f]{8}$/.exec(rest);
      const plainMatch = digestMatch ? null : /^([1-9]\d*)-(w?[0-9a-f]{48})(?:-[0-9a-f]{8})?$/.exec(rest);
      const match = digestMatch || plainMatch;
      if (!match) return { state: "live", deadMarkers: [] };
      const pid = Number(match[1]);
      const token = match[2];
      if (!Number.isSafeInteger(pid)) {
        return { state: "live", deadMarkers: [] };
      }
      if (pid === process.pid) {
        if (samePidTokenLive(token)) return { state: "live", deadMarkers: [] };
      } else {
        let isAlive = true;
        try { isAlive = alive(pid) !== false; } catch { isAlive = true; }
        if (isAlive) return { state: "live", deadMarkers: [] };
      }
      const identity = shadowFileIdentity(markerPath);
      if (identity) {
        deadMarkers.push({ path: markerPath, identity, pid, token, expectedInode: null, expectedBytes: null, expectedSha256: null });
      } else if (!pathDefinitelyAbsent(markerPath)) {
        return { state: "live", deadMarkers: [] };
      }
    } else if (name === legacyName) {
      const markerPath = join(dir, name);
      const parsed = readStrictProcessToken(markerPath);
      if (!parsed) return { state: "live", deadMarkers: [] };
      if (parsed.pid === process.pid) {
        if (isActiveSameProcessOwner(parsed.token)) return { state: "live", deadMarkers: [] };
      } else {
        let isAlive = true;
        try { isAlive = alive(parsed.pid) !== false; } catch { isAlive = true; }
        if (isAlive) return { state: "live", deadMarkers: [] };
      }
      const identity = shadowFileIdentity(markerPath);
      if (identity) {
        deadMarkers.push({ path: markerPath, identity, pid: parsed.pid, token: parsed.token, expectedInode: null, expectedBytes: null, expectedSha256: null });
      } else if (!pathDefinitelyAbsent(markerPath)) {
        return { state: "live", deadMarkers: [] };
      }
    }
  }
  return { state: deadMarkers.length > 0 ? "dead" : "none", deadMarkers };
}

export function canAdoptPreMetaRaw(dir, file, alive = processAlive) {
  const markers = inspectLinklessMarkers(dir, file, alive);
  if (markers.state === "live") return false;
  if (markers.state === "dead") return true;
  return dirSupportsHardlinks(dir);
}

export function clearLinklessMarker(marker, expectedIdentity = "") {
  if (!marker) return;
  try {
    if (expectedIdentity && shadowFileIdentity(marker) !== expectedIdentity) return;
    unlinkSync(marker);
  } catch {}
  releaseLockedFile(marker);
}

function isReleasedClaimFile(claim) {
  try {
    return readFileSync(claim, "utf8").startsWith("released\n");
  } catch {
    return false;
  }
}

export function acquireExclusiveClaimChain(dir, initialKey, access, root, { releasable = false } = {}) {
  let claimKey = initialKey;
  for (let hop = 0; hop < 64; hop += 1) {
    const claim = join(dir, `.owner-claim-${claimKey}`);
    let publishedIdentity = "";
    try {
      // Write strict "<pid>:<48-hex-token>\n" and guard linkless open("wx")
      // with an atomic per-writer .wx-<pid>-<token> filename so a SIGKILL
      // mid-claim-write never permanently strands takeover.
      writeShadowFile(claim, `${process.pid}:${rotationOwner}\n`, access, {
        exclusive: true,
        trackLinklessMarker: true,
        root,
        canRollbackPostPublish: ({ linkless } = {}) => releasable || linkless === true,
        onPublishedIdentity: (identity) => { publishedIdentity = identity; },
      });
      const id = publishedIdentity || shadowFileIdentity(claim);
      if (releasable && id) inFlightReleasableClaims.add(id);
      return { won: true, releasable, path: claim, identity: id };
    } catch (error) {
      if (releasable && publishedIdentity) {
        try {
          if (shadowFileIdentity(claim) === publishedIdentity) unlinkSync(claim);
        } catch {}
        releaseLockedFile(claim);
      }
      if (error?.code !== "EEXIST") throw error;
      let claimInfo;
      let claimIdentity = "";
      try {
        claimInfo = lstatSync(claim, { bigint: true });
        claimIdentity = claimInfo?.isFile() ? accessIdentity(claimInfo) : "";
      } catch {
        return { won: false, releasable: false, path: "", identity: "" };
      }
      if (!claimInfo?.isFile() || !claimIdentity) return { won: false, releasable: false, path: "", identity: "" };
      const nextKey = `${claimInfo.dev}-${claimInfo.ino}`;
      const parsed = readStrictProcessToken(claim);
      if (!parsed) {
        // An explicitly released claim ("released\n", written when release-time
        // unlink failed transiently) lets any peer or module chain immediately
        // without waiting for the original owner process to exit.
        if (isReleasedClaimFile(claim) && shadowFileIdentity(claim) === claimIdentity) {
          if (nextKey === claimKey) return { won: false, releasable: false, path: "", identity: "" };
          claimKey = nextKey;
          continue;
        }
        // Check whether a linkless claimant died mid-write of this claim inode.
        const markers = inspectLinklessMarkers(dir, claim);
        if (markers.state !== "dead") return { won: false, releasable: false, path: "", identity: "" };
        if (shadowFileIdentity(claim) !== claimIdentity || readStrictProcessToken(claim) !== null) {
          return { won: false, releasable: false, path: "", identity: "" };
        }
        if (nextKey === claimKey) return { won: false, releasable: false, path: "", identity: "" };
        claimKey = nextKey;
        continue;
      }
      if (parsed.pid === process.pid && parsed.token === rotationOwner) {
        // Confirm no successor already chained past this claim before reusing it.
        let deeperAbsent = false;
        try {
          lstatSync(join(dir, `.owner-claim-${nextKey}`));
        } catch (deeperErr) {
          if (deeperErr?.code === "ENOENT" || deeperErr?.code === "ENOTDIR") deeperAbsent = true;
          else return { won: false, releasable: false, path: "", identity: "" };
        }
        if (deeperAbsent) {
          // If a prior releasable call failed to unlink this claim (not currently
          // in-flight on this call stack), take ownership so THIS call's finally
          // retries unlinking it instead of stranding it for process lifetime.
          const takeRelease = releasable && !inFlightReleasableClaims.has(claimIdentity);
          if (takeRelease) inFlightReleasableClaims.add(claimIdentity);
          return { won: true, releasable: takeRelease, path: claim, identity: claimIdentity };
        }
        if (nextKey === claimKey) return { won: false, releasable: false, path: "", identity: "" };
        claimKey = nextKey;
        continue;
      }
      // A claim matching our PID with a different token may belong to a LIVE
      // sibling worker thread / host module (refuse) or a retired worker / dead
      // PID-reuse ancestor (chain to nextKey so any live successor holding a
      // deeper claim is respected without racing).
      if (parsed.pid === process.pid) {
        if (isActiveSameProcessOwner(parsed.token)) return { won: false, releasable: false, path: "", identity: "" };
      } else {
        let alive = true;
        try { alive = processAlive(parsed.pid) !== false; } catch { alive = true; }
        if (alive) return { won: false, releasable: false, path: "", identity: "" };
      }
      if (nextKey === claimKey) return { won: false, releasable: false, path: "", identity: "" };
      claimKey = nextKey;
    }
  }
  return { won: false, releasable: false, path: "", identity: "" };
}

export function releaseExclusiveClaim(claim) {
  if (!claim?.won || !claim.releasable || !claim.path || !claim.identity) return;
  inFlightReleasableClaims.delete(claim.identity);
  try {
    if (shadowFileIdentity(claim.path) !== claim.identity) return;
    unlinkSync(claim.path);
    releaseLockedFile(claim.path);
    return;
  } catch {}
  // Unlink failed transiently: tombstone the exact verified inode with
  // "released\n" so any peer (different module or different process) chains
  // past it immediately without waiting for our process to exit. NEVER unlink
  // a tombstoned claim later: a peer may already hold its successor link, and
  // deleting the predecessor would orphan that live successor.
  let fd = null;
  try {
    const flags = fsConstants.O_RDWR | (fsConstants.O_NOFOLLOW || 0);
    fd = openSync(claim.path, flags);
    if (shadowDescriptorIdentity(fd) === claim.identity) {
      writeSync(fd, "released\n", 0, "utf8");
      ftruncateSync(fd, 9);
      try { fsyncSync(fd); } catch {}
    }
  } catch {} finally {
    if (fd !== null) { try { closeSync(fd); } catch {} }
  }
  releaseLockedFile(claim.path);
}

export function winExclusiveClaimChain(dir, initialKey, access, root) {
  return acquireExclusiveClaimChain(dir, initialKey, access, root).won;
}

function claimAbsentSessionOwner(dir, owner, access, root) {
  // Serialize BOTH hardlink and linkless absent-owner writers through the same
  // exclusive "init" claim chain so mixed-capability writers cannot race to
  // publish owner and overwrite a peer's live PID via renameSync.
  if (!winExclusiveClaimChain(dir, "init", access, root)) return;
  if (!pathDefinitelyAbsent(owner)) return;
  try {
    writeShadowOwner(dir, access, root, { exclusive: true, noLinklessFallback: true });
    return;
  } catch (error) {
    if (error?.code === "EEXIST") return;
    if (!LINK_UNSUPPORTED_CODES.has(error?.code)) throw error;
  }
  if (!pathDefinitelyAbsent(owner)) return;
  writeShadowOwner(dir, access, root);
}

export function claimSharedSessionOwner(dir, access = {}, root = shadowRootForDir(dir)) {
  const owner = join(dir, "owner");
  if (!existsSync(owner)) {
    claimAbsentSessionOwner(dir, owner, access, root);
    return;
  }
  if (isLiveOtherSessionOwner(dir)) return;
  if (ownerPid(dir) === process.pid) return;
  // Dead owner takeover under a shared guard: serialize via an atomic per-inode
  // exclusive claim chain so two concurrent live processes observing the same
  // dead PID cannot overwrite each other's newly installed PID, while a dead
  // claimant never strands takeover permanently.
  let deadInfo;
  try {
    deadInfo = lstatSync(owner, { bigint: true });
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
      claimAbsentSessionOwner(dir, owner, access, root);
      return;
    }
    throw error;
  }
  if (!deadInfo.isFile()) return;
  const deadIdentity = `${deadInfo.dev}:${deadInfo.ino}`;
  if (!winExclusiveClaimChain(dir, `${deadInfo.dev}-${deadInfo.ino}`, access, root)) return;
  try {
    const current = lstatSync(owner, { bigint: true });
    if (!current.isFile() || `${current.dev}:${current.ino}` !== deadIdentity) return;
  } catch {
    return;
  }
  if (isLiveOtherSessionOwner(dir)) return;
  writeShadowOwner(dir, access, root);
}

function sessionDirLive(dir, alive = processAlive) {
  const owner = ownerPid(dir);
  if (owner === null) return true;
  if (!(owner > 0)) return false;
  try {
    return alive(owner) !== false;
  } catch {
    return true;
  }
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

export function shadowFileBody(sessionKey, body) {
  const key = String(sessionKey || "default").replace(/\s+/g, "");
  return `# spine-session ${key}\n${body || ""}`;
}

function readRawPinJournalEntry(filePath) {
  let fd;
  try {
    const before = lstatSync(filePath, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size <= 0n || before.size > BigInt(MAX_RAW_PIN_JOURNAL_BYTES)) {
      return null;
    }
    const noFollow = fsConstants.O_NOFOLLOW;
    fd = openSync(filePath, fsConstants.O_RDONLY | (noFollow ?? 0));
    const opened = fstatSync(fd, { bigint: true });
    const named = lstatSync(filePath, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || !named.isFile() || named.nlink !== 1n ||
        opened.dev !== named.dev || opened.ino !== named.ino || opened.size <= 0n ||
        opened.size > BigInt(MAX_RAW_PIN_JOURNAL_BYTES)) {
      return null;
    }
    const expected = Number(opened.size);
    const buffer = Buffer.alloc(expected + 1);
    const count = readSync(fd, buffer, 0, buffer.length, 0);
    if (count !== expected) return null;
    const parsed = JSON.parse(buffer.subarray(0, count).toString("utf8"));
    if (!parsed || typeof parsed !== "object" || parsed.v !== 1 ||
        !Number.isSafeInteger(parsed.seq) || parsed.seq < 1 ||
        !RAW_PIN_FILE_RE.test(parsed.name)) {
      return null;
    }
    const floorSeq = parsed.floorSeq === undefined ? parsed.seq : parsed.floorSeq;
    if (!Number.isSafeInteger(floorSeq) || floorSeq < 0 || floorSeq > parsed.seq) {
      return null;
    }
    return { seq: parsed.seq, floorSeq, name: parsed.name };
  } catch (error) {
    if (error?.code === "ENOENT") return "missing";
    return null;
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
  }
}

function readRawPinsOnce(dir) {
  const file = join(dir, RAW_PINS_NAME);
  let fd;
  let state;
  let baseIdentity = "";
  try {
    try {
      const before = lstatSync(file, { bigint: true });
      if (!before.isFile() || before.nlink !== 1n || before.size <= 0n || before.size > BigInt(MAX_RAW_PINS_BYTES)) {
        return { ok: false, missing: false, seq: -1, floorSeq: 0, pins: Object.create(null), journalFiles: [] };
      }
      const noFollow = fsConstants.O_NOFOLLOW;
      fd = openSync(file, fsConstants.O_RDONLY | (noFollow ?? 0));
      const opened = fstatSync(fd, { bigint: true });
      const named = lstatSync(file, { bigint: true });
      if (!opened.isFile() || opened.nlink !== 1n || !named.isFile() || named.nlink !== 1n ||
          opened.dev !== named.dev || opened.ino !== named.ino || opened.size <= 0n ||
          opened.size > BigInt(MAX_RAW_PINS_BYTES)) {
        return { ok: false, missing: false, seq: -1, floorSeq: 0, pins: Object.create(null), journalFiles: [] };
      }
      baseIdentity = `${opened.dev}:${opened.ino}`;
      const expected = Number(opened.size);
      const buffer = Buffer.alloc(expected + 1);
      const count = readSync(fd, buffer, 0, buffer.length, 0);
      if (count !== expected) {
        return { ok: false, missing: false, seq: -1, floorSeq: 0, pins: Object.create(null), journalFiles: [] };
      }
      const parsed = JSON.parse(buffer.subarray(0, count).toString("utf8"));
      if (!parsed || typeof parsed !== "object" || parsed.v !== 1 ||
          !Number.isSafeInteger(parsed.seq) || parsed.seq < 0 ||
          !parsed.pins || typeof parsed.pins !== "object" || Array.isArray(parsed.pins)) {
        return { ok: false, missing: false, seq: -1, floorSeq: 0, pins: Object.create(null), journalFiles: [] };
      }
      const floorSeq = parsed.floorSeq === undefined ? 0 : parsed.floorSeq;
      if (!Number.isSafeInteger(floorSeq) || floorSeq < 0 || floorSeq > parsed.seq) {
        return { ok: false, missing: false, seq: -1, floorSeq: 0, pins: Object.create(null), journalFiles: [] };
      }
      const pins = Object.create(null);
      for (const [name, value] of Object.entries(parsed.pins)) {
        if (!RAW_PIN_FILE_RE.test(name) || !Number.isSafeInteger(value) || value < 1 || value > parsed.seq) {
          return { ok: false, missing: false, seq: -1, floorSeq: 0, pins: Object.create(null), journalFiles: [] };
        }
        pins[name] = value;
      }
      state = { ok: true, missing: false, seq: parsed.seq, floorSeq, pins, journalFiles: [] };
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
        baseIdentity = "";
        state = { ok: true, missing: true, seq: 0, floorSeq: 0, pins: Object.create(null), journalFiles: [] };
      } else {
        return { ok: false, missing: false, seq: -1, floorSeq: 0, pins: Object.create(null), journalFiles: [] };
      }
    }
    // Keep the base fd OPEN through journal listing and final identity check
    // so the kernel cannot free or reuse its inode number across multiple
    // compactions while we assemble a consistent snapshot.
    let names = [];
    try {
      names = readdirSync(dir);
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") {
        return { ok: false, missing: false, seq: -1, floorSeq: 0, pins: Object.create(null), journalFiles: [] };
      }
    }
    const journalSeqCounts = new Map();
    for (const name of names) {
      if (!RAW_PIN_JOURNAL_RE.test(name)) continue;
      const entryPath = join(dir, name);
      const entry = readRawPinJournalEntry(entryPath);
      if (entry === "missing") continue;
      if (!entry) {
        return { ok: false, missing: false, seq: -1, floorSeq: 0, pins: Object.create(null), journalFiles: [] };
      }
      state.missing = false;
      if (entry.seq > state.seq) state.seq = entry.seq;
      if (entry.floorSeq > state.floorSeq) state.floorSeq = entry.floorSeq;
      if ((state.pins[entry.name] || 0) < entry.seq) state.pins[entry.name] = entry.seq;
      journalSeqCounts.set(entry.seq, (journalSeqCounts.get(entry.seq) || 0) + 1);
      state.journalFiles.push(entryPath);
    }
    state.journalSeqCounts = journalSeqCounts;
    let afterIdentity = "";
    try {
      const after = lstatSync(file, { bigint: true });
      if (after.isFile()) afterIdentity = `${after.dev}:${after.ino}`;
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") return { retry: true };
    }
    if (afterIdentity !== baseIdentity) return { retry: true };
    return state;
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
  }
}

function readRawPins(dir) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const state = readRawPinsOnce(dir);
    if (state?.retry) continue;
    if (state.ok && state.seq > 0) noteObservedRawPinSeq(dir, state.seq);
    return state;
  }
  return { ok: false, missing: false, seq: -1, floorSeq: 0, pins: Object.create(null), journalFiles: [] };
}

function serializeBoundedRawPins(dir, state, keepName = "") {
  const encode = () => JSON.stringify({
    v: 1,
    seq: state.seq,
    ...(state.floorSeq > 0 ? { floorSeq: state.floorSeq } : {}),
    pins: { ...state.pins },
  });
  let keys = Object.keys(state.pins);
  if (keys.length > MAX_RAW_PIN_ENTRIES) {
    for (const key of keys) {
      if (key !== keepName && !existsSync(join(dir, key))) delete state.pins[key];
    }
    keys = Object.keys(state.pins);
    if (keys.length > MAX_RAW_PIN_ENTRIES) {
      keys.sort((a, b) => state.pins[a] - state.pins[b] || a.localeCompare(b));
      let excess = keys.length - MAX_RAW_PIN_ENTRIES;
      for (const victim of keys) {
        if (excess <= 0) break;
        if (victim === keepName) continue;
        if (state.pins[victim] > state.floorSeq) state.floorSeq = state.pins[victim];
        delete state.pins[victim];
        excess -= 1;
      }
    }
  }
  let body = encode();
  while (Buffer.byteLength(body, "utf8") > MAX_RAW_PINS_BYTES) {
    const victims = Object.keys(state.pins)
      .filter((key) => key !== keepName)
      .sort((a, b) => state.pins[a] - state.pins[b] || a.localeCompare(b));
    if (!victims.length) break;
    const drop = Math.max(1, Math.ceil(victims.length / 8));
    for (let index = 0; index < drop && index < victims.length; index += 1) {
      const victim = victims[index];
      if (state.pins[victim] > state.floorSeq) state.floorSeq = state.pins[victim];
      delete state.pins[victim];
    }
    body = encode();
  }
  if (Buffer.byteLength(body, "utf8") > MAX_RAW_PINS_BYTES) {
    throw coordinationError(new Error("shadow raw pins exceed byte limit"));
  }
  return body;
}

function writeRawPinsLocked(dir, state, keepName = "", expectedIdentity = null) {
  verifyRotationScope();
  const path = scopedFile(join(dir, RAW_PINS_NAME), rotationScope.root);
  if (!path) throw coordinationError(new Error("shadow raw pins outside root scope"));
  const parent = dirname(path);
  const parentIdentity = rememberShadowParent(parent);
  const body = serializeBoundedRawPins(parent, state, keepName);
  const temp = join(parent, `.${RAW_PINS_NAME}-${randomBytes(8).toString("hex")}.tmp`);
  let fd;
  let created = false;
  try {
    fd = openSync(temp, "wx", 0o600);
    created = true;
    verifyRotationScope();
    if (parentIdentity && directoryIdentity(parent) !== parentIdentity) {
      retireRotationScope();
      throw coordinationError(new Error("shadow session directory identity changed"));
    }
    if (process.platform !== "win32") fchmodSync(fd, 0o600);
    writeFileSync(fd, body);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    if (expectedIdentity !== null && shadowFileIdentity(path) !== expectedIdentity) {
      return null;
    }
    renameSync(temp, path);
    created = false;
    return path;
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
    if (created) { try { unlinkSync(temp); } catch {} }
  }
}

function writeRawPinJournalLocked(dir, seq, name) {
  verifyRotationScope();
  const journalName = `.spine-raw-pin-${seq}-${randomBytes(8).toString("hex")}.json`;
  const path = scopedFile(join(dir, journalName), rotationScope.root);
  if (!path) throw coordinationError(new Error("shadow raw pin journal outside root scope"));
  const parent = dirname(path);
  const parentIdentity = rememberShadowParent(parent);
  const body = JSON.stringify({ v: 1, seq, floorSeq: seq, name });
  const temp = join(parent, `.spine-raw-pin-tmp-${randomBytes(8).toString("hex")}.tmp`);
  let fd;
  let created = false;
  try {
    fd = openSync(temp, "wx", 0o600);
    created = true;
    verifyRotationScope();
    if (parentIdentity && directoryIdentity(parent) !== parentIdentity) {
      retireRotationScope();
      throw coordinationError(new Error("shadow session directory identity changed"));
    }
    if (process.platform !== "win32") fchmodSync(fd, 0o600);
    writeFileSync(fd, body);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temp, path);
    created = false;
    return path;
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
    if (created) { try { unlinkSync(temp); } catch {} }
  }
}

export function readSessionRawPinSeq(dir) {
  const state = readRawPins(dir);
  if (!state.ok) return -1;
  return state.seq;
}

export function recordSessionRawPin(dir, rawFileName, root = shadowRootForDir(dir)) {
  const name = basename(String(rawFileName || ""));
  if (!RAW_PIN_FILE_RE.test(name)) return false;
  return withShadowRoot(root, () => {
    const canonDir = canonicalRawPinDir(dir);
    const sharedOverlap = rotationScope.guard?.owned === false;
    if (sharedOverlap) {
      // Under a non-exclusive shared/recovered lock, NEVER overwrite the shared
      // .spine-raw-pins.json file. Publish an immutable append-only journal
      // entry and re-read to ensure linearizability: if another process
      // published at >= nextSeq while we paused before renameSync, advance to a
      // strictly higher unique sequence so no watermark sampled during our
      // pause can exceed our committed pin.
      for (let attempt = 0; attempt < 16; attempt += 1) {
        const observedBefore = readExactObservedRawPinSeq(canonDir);
        const state = readRawPins(dir);
        if (!state.ok) throw coordinationError(new Error("shadow raw pins unreadable"));
        const baseSeq = Math.max(state.seq, observedBefore);
        if (baseSeq >= Number.MAX_SAFE_INTEGER || !Number.isSafeInteger(baseSeq + 1)) {
          throw coordinationError(new Error("shadow raw pins sequence overflow"));
        }
        const nextSeq = baseSeq + 1;
        writeRawPinJournalLocked(dir, nextSeq, name);
        noteObservedRawPinSeq(canonDir, nextSeq);
        bumpSessionRawPinEpoch();
        const after = readRawPins(dir);
        if (!after.ok) throw coordinationError(new Error("shadow raw pins unreadable"));
        const sameSeqCount = after.journalSeqCounts?.get(nextSeq) || 0;
        if (after.seq === nextSeq && sameSeqCount === 1) {
          noteTouchedSessionRaw(dir, name);
          return true;
        }
      }
      throw coordinationError(new Error("shadow raw pins concurrent journal did not settle"));
    }
    const exactObserved = readExactObservedRawPinSeq(canonDir);
    const sketchObserved = readObservedRawPinSeq(canonDir);
    const state = readRawPins(dir);
    if (!state.ok) throw coordinationError(new Error("shadow raw pins unreadable"));
    let baseSeq = state.seq;
    if (exactObserved > baseSeq) {
      state.floorSeq = Math.max(state.floorSeq || 0, exactObserved);
      baseSeq = exactObserved;
    }
    if (baseSeq >= Number.MAX_SAFE_INTEGER || !Number.isSafeInteger(baseSeq + 1)) {
      throw coordinationError(new Error("shadow raw pins sequence overflow"));
    }
    state.seq = baseSeq + 1;
    // If the overflow Count-Min Sketch observed a higher sequence than disk
    // (possible rollback in an overflow session), raise floorSeq = state.seq
    // WITHOUT advancing baseSeq to the approximate sketch value: unrelated
    // MAX_SAFE_INTEGER collisions never overflow a fresh session, while a real
    // rollback can never be concealed by catching up to the sketch sequence.
    if (sketchObserved > baseSeq) {
      state.floorSeq = Math.max(state.floorSeq || 0, state.seq);
    }
    state.pins[name] = state.seq;
    writeRawPinsLocked(dir, state, name);
    // Compact journal entries that are now durably folded into .spine-raw-pins.json.
    for (const journalPath of state.journalFiles || []) {
      try {
        const info = lstatSync(journalPath, { bigint: true });
        if (info.isFile() && info.nlink === 1n) unlinkSync(journalPath);
      } catch {}
    }
    noteObservedRawPinSeq(canonDir, state.seq);
    bumpSessionRawPinEpoch();
    noteTouchedSessionRaw(dir, name);
    return true;
  });
}

function readPendingCutSidecar(backupPath, alive = processAlive, recoveredOwner = "") {
  const pending = `${backupPath}.pending`;
  let fd;
  try {
    const before = lstatSync(pending, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size <= 0n || before.size > BigInt(MAX_PENDING_SIDECAR_BYTES)) {
      return "unknown";
    }
    const noFollow = fsConstants.O_NOFOLLOW;
    fd = openSync(pending, fsConstants.O_RDONLY | (noFollow ?? 0));
    const opened = fstatSync(fd, { bigint: true });
    const named = lstatSync(pending, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || !named.isFile() || named.nlink !== 1n ||
        opened.dev !== named.dev || opened.ino !== named.ino || opened.size <= 0n ||
        opened.size > BigInt(MAX_PENDING_SIDECAR_BYTES)) {
      return "unknown";
    }
    const expected = Number(opened.size);
    const buffer = Buffer.alloc(expected + 1);
    const count = readSync(fd, buffer, 0, buffer.length, 0);
    if (count !== expected) return "unknown";
    const raw = buffer.subarray(0, count).toString("utf8");
    // Legacy df6ff02 pending markers stored literal "1" for unpublished cuts.
    if (raw === "1") return "orphan";
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || parsed.v !== 1) return "unknown";
    if (parsed.state === "orphan") return "orphan";
    if (parsed.state === "inflight" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0) {
      if (recoveredOwner && typeof parsed.owner === "string" && parsed.owner === recoveredOwner) {
        return "orphan";
      }
      if (parsed.pid === process.pid) {
        if (isLiveInProcessPendingBackup(backupPath)) return "inflight";
        // If written by another live thread/isolate in this process on a
        // separate bus whose registration table we cannot inspect, fail closed.
        if (typeof parsed.bus === "string" && parsed.bus && parsed.bus !== shadowRawPinBusId()) {
          return "inflight";
        }
        return "orphan";
      }
      let live = true;
      try { live = alive(parsed.pid) !== false; } catch { live = true; }
      return live ? "inflight" : "orphan";
    }
    return "unknown";
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return "absent";
    return "unknown";
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
  }
}

function markCutPendingLocked(backupFile) {
  verifyRotationScope();
  const name = basename(String(backupFile || ""));
  if (!PENDING_BACKUP_NAME_RE.test(name)) {
    throw coordinationError(new Error("shadow pending marker requires a cut or official filename"));
  }
  const scoped = scopedFile(`${backupFile}.pending`, rotationScope.root);
  if (!scoped) throw coordinationError(new Error("shadow pending marker outside root scope"));
  const parent = dirname(scoped);
  const parentIdentity = rememberShadowParent(parent);
  const payload = JSON.stringify({
    v: 1,
    state: "inflight",
    pid: process.pid,
    bus: shadowRawPinBusId(),
    // Only stamp the lock owner token when this scope actually owns the lock.
    // Under a recovered dead-holder lock (owned === false), guard.record.id is
    // the DEAD holder's token and must never be copied into a fresh live marker.
    ...(rotationScope.guard?.owned && rotationScope.guard?.record?.id ? { owner: rotationScope.guard.record.id } : {}),
  });
  // Publish the complete marker atomically via temp + linkSync so no live
  // writer ever exposes a 0-byte .pending file that a separate-bus sweeper
  // could mistake for an empty crash marker. Fall back to open("wx") only on
  // filesystems without hardlink support, verifying post-write identity.
  const temp = join(parent, `.${name}.pending-${randomBytes(8).toString("hex")}.tmp`);
  let fd;
  let tempCreated = false;
  let tempIdentity = "";
  let created = false;
  let createdIdentity = "";
  const registered = registerLivePendingBackup(backupFile);
  if (!registered) {
    throw coordinationError(new Error("shadow live-pending registration table is saturated"));
  }
  try {
    fd = openSync(temp, "wx", 0o600);
    tempCreated = true;
    tempIdentity = shadowFileIdentity(temp, fd);
    verifyRotationScope();
    if (parentIdentity && directoryIdentity(parent) !== parentIdentity) {
      retireRotationScope();
      throw coordinationError(new Error("shadow session directory identity changed"));
    }
    if (process.platform !== "win32") fchmodSync(fd, 0o600);
    writeFileSync(fd, payload);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    let linked = false;
    try {
      linkSync(temp, scoped);
      linked = true;
      created = true;
      createdIdentity = tempIdentity;
    } catch (error) {
      if (error?.code === "EEXIST") throw error;
      if (!["EPERM", "ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EINVAL", "EXDEV"].includes(error?.code)) {
        throw error;
      }
    }
    if (linked) {
      try {
        unlinkSync(temp);
        tempCreated = false;
      } catch (unlinkError) {
        // Never leave a multiply-linked .pending marker behind if removing the
        // staging temp link fails; roll back the link we just published.
        try {
          const st = lstatSync(scoped, { bigint: true });
          const tp = lstatSync(temp, { bigint: true });
          if (st.isFile() && tp.isFile() && st.dev === tp.dev && st.ino === tp.ino) {
            unlinkSync(scoped);
            created = false;
          }
        } catch {}
        throw unlinkError;
      }
      noteTouchedSessionRaw(parent, name);
      return { path: scoped, identity: createdIdentity };
    }
    // Linkless filesystem fallback: remove staging temp (fail closed on error)
    // before falling back to open("wx") + post-write identity check.
    unlinkSync(temp);
    tempCreated = false;
    fd = openSync(scoped, "wx", 0o600);
    created = true;
    createdIdentity = shadowFileIdentity(scoped, fd);
    verifyRotationScope();
    if (parentIdentity && directoryIdentity(parent) !== parentIdentity) {
      retireRotationScope();
      throw coordinationError(new Error("shadow session directory identity changed"));
    }
    if (process.platform !== "win32") fchmodSync(fd, 0o600);
    writeFileSync(fd, payload);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    if (!createdIdentity || shadowFileIdentity(scoped) !== createdIdentity) {
      created = false;
      throw coordinationError(new Error("shadow pending marker vanished during creation"));
    }
    noteTouchedSessionRaw(parent, name);
    return { path: scoped, identity: createdIdentity };
  } catch (error) {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
    if (tempCreated) {
      try {
        const sameParent = !parentIdentity || directoryIdentity(parent) === parentIdentity;
        if (sameParent && tempIdentity) {
          const info = lstatSync(temp, { bigint: true });
          if (info.isFile() && info.nlink === 1n && shadowFileIdentity(temp) === tempIdentity) {
            unlinkSync(temp);
          }
        }
      } catch {}
    }
    if (created) {
      try {
        const sameParent = !parentIdentity || directoryIdentity(parent) === parentIdentity;
        if (sameParent && createdIdentity) {
          const info = lstatSync(scoped, { bigint: true });
          if (info.isFile() && info.nlink === 1n && shadowFileIdentity(scoped) === createdIdentity) {
            unlinkSync(scoped);
          }
        }
      } catch {}
    }
    throw error;
  } finally {
    if (registered) unregisterLivePendingBackup(backupFile);
  }
}

function markCutOrphanedLocked(backupFile) {
  verifyRotationScope();
  const name = basename(String(backupFile || ""));
  if (!PENDING_BACKUP_NAME_RE.test(name)) return false;
  const scoped = scopedFile(`${backupFile}.pending`, rotationScope.root);
  if (!scoped) return false;
  const parent = dirname(scoped);
  const parentIdentity = rememberShadowParent(parent);
  try {
    const existing = lstatSync(scoped, { bigint: true });
    if (!existing.isFile() || existing.nlink !== 1n) return false;
  } catch {
    return false;
  }
  const temp = join(parent, `.${name}.pending-${randomBytes(8).toString("hex")}.tmp`);
  let fd;
  let created = false;
  try {
    fd = openSync(temp, "wx", 0o600);
    created = true;
    verifyRotationScope();
    if (parentIdentity && directoryIdentity(parent) !== parentIdentity) {
      retireRotationScope();
      throw coordinationError(new Error("shadow session directory identity changed"));
    }
    if (process.platform !== "win32") fchmodSync(fd, 0o600);
    writeFileSync(fd, JSON.stringify({ v: 1, state: "orphan" }));
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temp, scoped);
    created = false;
    return true;
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
    if (created) { try { unlinkSync(temp); } catch {} }
  }
}

export function markSessionCutOrphaned(dir, backupFileName, root = shadowRootForDir(dir)) {
  const name = basename(String(backupFileName || ""));
  if (!PENDING_BACKUP_NAME_RE.test(name)) return false;
  try {
    return withShadowRoot(root, () => markCutOrphanedLocked(join(dir, name)));
  } catch {
    return false;
  }
}

function unlinkPendingSidecarLocked(backupFile) {
  const pending = scopedFile(`${backupFile}.pending`, rotationScope.root);
  if (!pending) return false;
  try {
    const info = lstatSync(pending, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n) return false;
    unlinkSync(pending);
    return true;
  } catch (error) {
    return error?.code === "ENOENT";
  }
}

function isStandaloneEmptyMarker(backupPath) {
  try {
    const info = lstatSync(`${backupPath}.pending`, { bigint: true });
    return info.isFile() && info.nlink === 1n && info.size === 0n;
  } catch {
    return false;
  }
}

function trySweepInterruptedStagingPairLocked(dirPath, backupName, backupPath, names, alive, recoveredOwner) {
  const pending = scopedFile(`${backupPath}.pending`, rotationScope.root);
  if (!pending) return false;
  let pendingInfo;
  try {
    pendingInfo = lstatSync(pending, { bigint: true });
  } catch {
    return false;
  }
  if (!pendingInfo.isFile() || pendingInfo.nlink !== 2n ||
      pendingInfo.size <= 0n || pendingInfo.size > BigInt(MAX_PENDING_SIDECAR_BYTES)) {
    return false;
  }
  // Only recover an interrupted linkSync->unlink(temp) pair when BOTH links of
  // this nlink=2 inode are accounted for by the marker and its own staging temp
  // file in this same directory (zero external hardlinks).
  const prefix = `.${backupName}.pending-`;
  let stagingPath = "";
  for (const entryName of names) {
    if (!entryName.startsWith(prefix) || !entryName.endsWith(".tmp")) continue;
    const suffix = entryName.slice(prefix.length, -4);
    if (!/^[0-9a-f]{16}$/.test(suffix)) continue;
    const candidate = scopedFile(join(dirPath, entryName), rotationScope.root);
    if (!candidate) continue;
    try {
      const info = lstatSync(candidate, { bigint: true });
      if (info.isFile() && info.nlink === 2n && info.dev === pendingInfo.dev && info.ino === pendingInfo.ino) {
        stagingPath = candidate;
        break;
      }
    } catch {}
  }
  if (!stagingPath) return false;
  let fd;
  try {
    const noFollow = fsConstants.O_NOFOLLOW;
    fd = openSync(pending, fsConstants.O_RDONLY | (noFollow ?? 0));
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 2n || opened.dev !== pendingInfo.dev || opened.ino !== pendingInfo.ino ||
        opened.size <= 0n || opened.size > BigInt(MAX_PENDING_SIDECAR_BYTES)) {
      return false;
    }
    const expected = Number(opened.size);
    const buffer = Buffer.alloc(expected + 1);
    const count = readSync(fd, buffer, 0, buffer.length, 0);
    if (count !== expected) return false;
    const parsed = JSON.parse(buffer.subarray(0, count).toString("utf8"));
    if (!parsed || typeof parsed !== "object" || parsed.v !== 1 || parsed.state !== "inflight" ||
        !Number.isSafeInteger(parsed.pid) || parsed.pid <= 0) {
      return false;
    }
    let isOrphan = false;
    if (recoveredOwner && typeof parsed.owner === "string" && parsed.owner === recoveredOwner) {
      isOrphan = true;
    } else if (parsed.pid === process.pid) {
      isOrphan = !isLiveInProcessPendingBackup(backupPath) &&
        !(typeof parsed.bus === "string" && parsed.bus && parsed.bus !== shadowRawPinBusId());
    } else {
      try { isOrphan = alive(parsed.pid) === false; } catch { isOrphan = false; }
    }
    if (!isOrphan) return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
  }
  try {
    unlinkSync(stagingPath);
  } catch {
    return false;
  }
  return unlinkPendingSidecarLocked(backupPath);
}

function sweepSessionPendingDirLocked(dirPath, alive, sharedOverlap, recoveredOwner, protect, deadSession = false) {
  if (!existsSync(dirPath)) return;
  let names = [];
  try { names = readdirSync(dirPath); } catch { return; }
  for (const name of names) {
    const match = PENDING_SIDECAR_NAME_RE.exec(name);
    if (!match) continue;
    const basePath = join(dirPath, match[1]);
    let canonicalBase;
    try { canonicalBase = join(realDirectory(dirname(basePath)), basename(basePath)); } catch { canonicalBase = resolve(basePath); }
    // Never sweep a protected path (including the destination cut path of an
    // active saveShadowTransaction so an existing destination marker still
    // fails closed in markCutPendingLocked) or a live registered backup.
    if (protect?.has(canonicalBase) || isLiveInProcessPendingBackup(basePath)) continue;
    if (existsSync(basePath)) continue;
    const sidecarState = readPendingCutSidecar(basePath, alive, recoveredOwner);
    if (sidecarState === "unknown" && !isStandaloneEmptyMarker(basePath)) {
      if (deadSession) {
        if (sharedOverlap) continue;
        const owner = ownerPid(dirPath);
        if (!(owner > 0)) continue;
        let live = true;
        try { live = alive(owner) !== false; } catch { live = true; }
        if (live) continue;
      }
      trySweepInterruptedStagingPairLocked(dirPath, match[1], basePath, names, alive, recoveredOwner);
      continue;
    }
    // Never remove an inflight marker OR a nonempty unknown marker (corrupt,
    // unrecognized, symlinked, or externally multiply-linked); only sweep
    // confirmed orphans and standalone 0-byte crash markers.
    if (sidecarState !== "orphan" && !isStandaloneEmptyMarker(basePath)) continue;
    if (deadSession) {
      if (sharedOverlap) continue;
      // Re-verify sibling owner is still dead right before sweeping.
      const owner = ownerPid(dirPath);
      if (!(owner > 0)) continue;
      let live = true;
      try { live = alive(owner) !== false; } catch { live = true; }
      if (live) continue;
      unlinkPendingSidecarLocked(basePath);
      continue;
    }
    unlinkPendingSidecarLocked(basePath);
  }
}

function sweepOrphanPendingSidecarsLocked(root, sessionPath, currentKey, alive, sharedOverlap, recoveredOwner, protect) {
  sweepSessionPendingDirLocked(sessionPath, alive, sharedOverlap, recoveredOwner, protect, false);
  // Under a non-exclusive shared/recovered lock, never sweep sibling session
  // directories where a sibling could concurrently revive.
  if (sharedOverlap) return;
  let entries = [];
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === currentKey) continue;
    const siblingPath = join(root, entry.name);
    const owner = ownerPid(siblingPath);
    if (!(owner > 0)) continue;
    let live = true;
    try { live = alive(owner) !== false; } catch { live = true; }
    if (!live) {
      sweepSessionPendingDirLocked(siblingPath, alive, sharedOverlap, recoveredOwner, protect, true);
    }
  }
}

export function clearSessionCutPending(dir, cutFileName, root = shadowRootForDir(dir)) {
  const name = basename(String(cutFileName || ""));
  if (!PENDING_BACKUP_NAME_RE.test(name)) return false;
  // Record touch BEFORE clearing .pending so a queued save dispatched before
  // flush preserves this newly committed backup even after .pending is gone.
  noteTouchedSessionRaw(dir, name);
  try {
    return withShadowRoot(root, () => unlinkPendingSidecarLocked(join(dir, name)));
  } catch {
    return false;
  }
}

export function discardUnpublishedCut(root, file, protectPaths = []) {
  if (!root || !file) return false;
  const name = basename(String(file));
  if (!PENDING_BACKUP_NAME_RE.test(name)) return false;
  try {
    return withShadowRoot(root, () => {
      const scoped = scopedFile(file, rotationScope.root);
      if (!scoped) return false;
      const protect = new Set((protectPaths || []).filter(Boolean).map((item) => {
        try { return join(realDirectory(dirname(item)), basename(item)); } catch { return resolve(item); }
      }));
      if (protect.has(scoped)) return false;
      let removed = false;
      try {
        const info = lstatSync(scoped, { bigint: true });
        if (!info.isFile() || info.nlink !== 1n) return false;
        unlinkSync(scoped);
        removed = true;
      } catch (error) {
        if (error?.code === "ENOENT") removed = true;
        else return false;
      }
      releaseLockedFile(scoped);
      shadowUsage = null;
      unlinkPendingSidecarLocked(scoped);
      return removed;
    });
  } catch {
    return false;
  }
}

function rawPinnedByLedger(pinState, fileName, watermark, sessionPath = "") {
  if (!Number.isSafeInteger(watermark)) return false;
  const observed = sessionPath ? readObservedRawPinSeq(sessionPath) : 0;
  const minExpected = Math.max(watermark, observed);
  if (watermark < 0 || !pinState?.ok || pinState.seq < minExpected) return true;
  const effectiveSeq = Math.max(pinState.pins[fileName] ?? 0, pinState.floorSeq || 0);
  return effectiveSeq > watermark;
}

export const STATS_NAME = "spine-stats.json";
export const CUTS_NAME = "spine-cuts.jsonl";
export const DECISIONS_NAME = "spine-decisions.jsonl";
export const MAINTENANCE_NAME = "spine-maintenance.jsonl";
const CUTS_LOG_MAX_BYTES = 1024 * 1024;
const MAINTENANCE_LOG_MAX_BYTES = 256 * 1024;

export function appendDecision(dir, record = {}, { protectPaths = [], rotationIO = {} } = {}) {
  try {
    if (!existsSync(dir)) return false;
    const body = `${JSON.stringify({
      v: 1,
      ts: new Date().toISOString(),
      ...record,
    })}\n`;
    const file = join(dir, DECISIONS_NAME);
    return withShadowRoot(dir, () => {
      const path = scopedFile(file, rotationScope.root);
      if (!path) throw coordinationError(new Error("shadow decision outside root scope"));
      const rotationKey = rotationScope.root;
      const now = Date.now();
      const lastRotation = decisionRotationAt.get(rotationKey) || 0;
      const incomingBytes = Buffer.byteLength(body, "utf8");
      const cap = shadowMaxBytes();
      let knownUsage = decisionUsageBytes.get(rotationKey);
      let rootMtime = null;
      try { rootMtime = statSync(rotationKey).mtimeMs; } catch {}
      const knownMtime = decisionUsageMtime.get(rotationKey);
      const fastPath = rotationScope.exclusive && shadowUsage?.root === rotationKey &&
        shadowUsage?.identity === rotationScope.identity &&
        now - lastRotation < DECISION_ROTATION_INTERVAL_MS &&
        Number.isSafeInteger(knownUsage) && rootMtime !== null && knownMtime === rootMtime;
      if (!fastPath) {
        const rotation = rotateShadowLocked({
          ...rotationIO,
          incomingBytes,
          protectPath: path,
          protectPaths,
          sessionKey: record.sid || record.sessionId || "default",
          cap,
        });
        if (!rotation.ok || rotation.oversize) return false;
        decisionRotationAt.set(rotationKey, now);
        knownUsage = rotation.used;
        decisionUsageBytes.set(rotationKey, knownUsage);
        try { decisionUsageMtime.set(rotationKey, statSync(rotationKey).mtimeMs); } catch {}
      } else if (Number.isSafeInteger(knownUsage) && knownUsage + incomingBytes > cap) {
        return false;
      }
      if (existsSync(path)) {
        const beforeOpen = lstatSync(path, { bigint: true });
        if (!beforeOpen.isFile() || beforeOpen.nlink !== 1n) {
          throw coordinationError(new Error("shadow decision is not a single-link regular file"));
        }
        const noFollow = fsConstants.O_NOFOLLOW;
        const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | (noFollow ?? 0));
        try {
          const opened = fstatSync(fd, { bigint: true });
          const named = lstatSync(path, { bigint: true });
          if (!opened.isFile() || opened.nlink !== 1n || !named.isFile() || named.nlink !== 1n ||
              opened.dev !== named.dev || opened.ino !== named.ino) {
            throw coordinationError(new Error("shadow decision identity changed"));
          }
          writeFileSync(fd, body);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        if (shadowUsage && isPluginShadowName(basename(path))) {
          shadowUsage.bytes += Buffer.byteLength(body, "utf8");
        }
        decisionUsageBytes.set(rotationKey, (knownUsage ?? 0) + incomingBytes);
        if (rootMtime !== null) decisionUsageMtime.set(rotationKey, rootMtime);
      } else {
        writeShadowFileLocked(path, body, {}, {
          exclusive: false,
          write: writeFileSync,
          unlink: unlinkSync,
          accessPath: file,
        });
        decisionUsageBytes.set(rotationKey, (knownUsage ?? 0) + incomingBytes);
        if (rootMtime !== null) decisionUsageMtime.set(rotationKey, rootMtime);
      }
      return true;
    });
  } catch {
    return false;
  }
}

export function readCutStats(dir) {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, STATS_NAME), "utf8"));
    return {
      ...Object.fromEntries(["ingressOffloadCount","ingressSavedTokens","stageFoldCount","recallCount"]
        .filter(k => Number.isSafeInteger(parsed[k]) && parsed[k] > 0).map(k => [k, parsed[k]])),
      cuts: Number(parsed.cuts) || 0,
      savedTokens: Number(parsed.savedTokens) || 0,
      rewriteTokens: Number(parsed.rewriteTokens) || 0,
      drains: Number(parsed.drains) || 0,
    };
  } catch {
    return { cuts: 0, savedTokens: 0, rewriteTokens: 0, drains: 0 };
  }
}

export function drainRewrite(notes) {
  const cuts = (notes || []).filter((note) => note?.kind === "cut" && note.saved > 0);
  if (!cuts.length) return 0;
  const later = cuts.slice(1).reduce((sum, note) => sum + (note.saved || 0), 0);
  return Math.max(0, (cuts[0].afterPrefix || 0) - later);
}

function acquireStatsLock(lock) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let fd;
    let created = false;
    try {
      fd = openSync(lock, "wx", 0o600);
      created = true;
      writeFileSync(fd, String(process.pid));
      fsyncSync(fd);
      return fd;
    } catch (error) {
      if (fd !== undefined) {
        try { closeSync(fd); } catch {}
      }
      if (created) {
        try { unlinkSync(lock); } catch {}
      }
      if (error?.code !== "EEXIST") return null;
      let pid = null;
      let observedText = "";
      let observedStat;
      try {
        observedText = readFileSync(lock, "utf8").trim();
        pid = /^[1-9]\d*$/.test(observedText) ? Number(observedText) : null;
        observedStat = statSync(lock);
      } catch {
        return null;
      }
      const dead = pid !== null && processAlive(pid) === false;
      // Pre-1.1.12 locks were empty files. Only recover one that is old enough
      // to be a legacy crash artifact; a just-created empty lock may still be
      // between open(wx) and its PID write.
      const legacyEmpty = observedText === "" && Number.isFinite(observedStat?.mtimeMs) &&
        Date.now() - observedStat.mtimeMs >= 1000;
      if (dead || legacyEmpty) {
        const recovery = `${lock}.recover`;
        let recoveryFd;
        let removed = false;
        try {
          recoveryFd = openSync(recovery, "wx", 0o600);
          writeFileSync(recoveryFd, String(process.pid));
          fsyncSync(recoveryFd);
        } catch (recoveryError) {
          if (recoveryFd !== undefined) {
            try { closeSync(recoveryFd); } catch {}
            try { unlinkSync(recovery); } catch {}
          }
          if (recoveryError?.code === "EEXIST") {
            let recoveryPid = null;
            try {
              const text = readFileSync(recovery, "utf8").trim();
              recoveryPid = /^[1-9]\d*$/.test(text) ? Number(text) : null;
            } catch {}
            if (recoveryPid !== null && processAlive(recoveryPid) === false) {
              try { unlinkSync(recovery); } catch {}
              continue;
            }
          }
          return null;
        }
        try {
          let current = "";
          let currentStat;
          try {
            current = readFileSync(lock, "utf8").trim();
            currentStat = statSync(lock);
          } catch {}
          const unchanged = current === observedText && currentStat && observedStat &&
            currentStat.dev === observedStat.dev && currentStat.ino === observedStat.ino &&
            currentStat.size === observedStat.size && currentStat.mtimeMs === observedStat.mtimeMs;
          if (unchanged && (dead || legacyEmpty)) {
            try { unlinkSync(lock); removed = true; } catch {}
          }
        } finally {
          try { closeSync(recoveryFd); } catch {}
          try { unlinkSync(recovery); } catch {}
        }
        if (removed) continue;
      }
      return null;
    }
  }
  return null;
}

function withCutStatsLock(dir, action) {
  const lock = join(dir, "spine-stats.lock");
  const fd = acquireStatsLock(lock);
  if (fd === null) return null;
  try {
    return action();
  } catch {
    return null;
  } finally {
    try { closeSync(fd); } catch {}
    try { unlinkSync(lock); } catch {}
  }
}

function completeLogSuffix(bytes, discardFirst) {
  const first = discardFirst ? bytes.indexOf(0x0a) + 1 : 0;
  const end = bytes.lastIndexOf(0x0a) + 1;
  if ((discardFirst && !first) || end <= first) return Buffer.alloc(0);
  return bytes.subarray(first, end);
}

function logSuffix(fd, size, budget) {
  // Include one byte before the retained range to recognize an exact line boundary.
  const offset = Math.max(0, size - budget - 1);
  const bytes = Buffer.alloc(size - offset);
  let read = 0;
  while (read < bytes.length) {
    const count = readSync(fd, bytes, read, bytes.length - read, offset + read);
    if (!count) break;
    read += count;
  }
  return completeLogSuffix(bytes.subarray(0, read), size > budget);
}

function verifyLogFile(file, observed) {
  const named = lstatSync(file, { bigint: true });
  if (!named.isFile() || named.nlink !== 1n || !observed.isFile() || observed.nlink !== 1n ||
      !accessIdentity(named) || accessIdentity(named) !== accessIdentity(observed) ||
      named.size !== observed.size || named.mtimeNs !== observed.mtimeNs || named.ctimeNs !== observed.ctimeNs) {
    throw new Error("spine: log identity changed");
  }
}

function replaceLog(file, observed, retained, incoming) {
  const tmp = `${file}.${process.pid}-${randomBytes(8).toString("hex")}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, Buffer.concat([retained, incoming]));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    verifyLogFile(file, observed);
    renameSync(tmp, file);
  } finally {
    try { unlinkSync(tmp); } catch {}
  }
}

function appendBoundedLog(file, body, maxBytes) {
  const bytes = Buffer.from(body);
  const incoming = bytes.length <= maxBytes
    ? bytes
    : completeLogSuffix(bytes.subarray(bytes.length - maxBytes - 1), true);
  let before;
  try {
    before = lstatSync(file, { bigint: true });
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    if (incoming.length) writeFileSync(file, incoming, { flag: "wx", mode: 0o600 });
    return;
  }
  if (!before.isFile() || before.nlink !== 1n) throw new Error("spine: unsupported log target");
  const fd = openSync(file, fsConstants.O_RDWR | fsConstants.O_APPEND | (fsConstants.O_NOFOLLOW ?? 0));
  let observed;
  let retained;
  try {
    observed = fstatSync(fd, { bigint: true });
    verifyLogFile(file, before);
    verifyLogFile(file, observed);
    const size = Number(observed.size);
    if (!Number.isSafeInteger(size)) throw new Error("spine: invalid log size");
    const last = Buffer.alloc(1);
    const complete = size === 0 || (readSync(fd, last, 0, 1, size - 1) === 1 && last[0] === 0x0a);
    if (complete && size + incoming.length <= maxBytes) {
      if (incoming.length) writeFileSync(fd, incoming);
      return;
    }
    retained = logSuffix(fd, size, maxBytes - incoming.length);
  } finally {
    closeSync(fd);
  }
  replaceLog(file, observed, retained, incoming);
}

export function appendMaintenanceStatus(dir, record) {
  try {
    if (!existsSync(dir)) return false;
    const root = ensureShadowDirIdentity(dir);
    return withCutStatsLock(dir, () => {
      if (!root || directoryIdentity(dir) !== root) return false;
      const line = JSON.stringify({ v: 1, ts: new Date().toISOString(), ...record });
      appendBoundedLog(join(dir, MAINTENANCE_NAME), `${line}\n`, MAINTENANCE_LOG_MAX_BYTES);
      return true;
    }) === true;
  } catch {
    return false;
  }
}

function writeCutStats(dir, next) {
  const file = join(dir, STATS_NAME);
  const tmp = `${file}.${process.pid}-${randomBytes(8).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(next), { flag: "wx", mode: 0o600 });
    renameSync(tmp, file);
    return next;
  } finally {
    try { unlinkSync(tmp); } catch {}
  }
}

export function flushDrainStats(dir, notes, meta = {}) {
  const cuts = (notes || []).filter((note) => note?.kind === "cut" && note.saved > 0);
  const charged = drainRewrite(notes);
  const saved = cuts.reduce((sum, note) => sum + note.saved, 0);
  const firstCut = (notes || []).findIndex((note) => note?.kind === "cut");
  const lines = (notes || []).map((note, index) => JSON.stringify({
    v: 1,
    ts: new Date().toISOString(),
    sid: meta.sid || "",
    kind: note.kind || "cut",
    pass: index,
    drain: meta.drain === true,
    saved: note.saved || 0,
    ...(meta.trigger === "mid-turn" && Number.isSafeInteger(meta.stepEndSeq) && meta.stepEndSeq >= 0
      ? { trigger: "mid-turn", stepEndSeq: meta.stepEndSeq }
      : meta.trigger === "turn-end" ? { trigger: "turn-end" } : {}),
    rewriteCharged: index === firstCut ? charged : 0,
    tailBeyondKept: note.tailBeyondKept || 0,
    prefix: note.prefix || 0,
    afterPrefix: note.afterPrefix || 0,
    tokens: note.tokens || 0,
    total: note.total || 0,
    gate: note.gate || "cut",
  }));
  if (!lines.length) return charged;
  withCutStatsLock(dir, () => {
    if (cuts.length) {
      try {
        const prev = readCutStats(dir);
        writeCutStats(dir, {
          ...prev,
          cuts: prev.cuts + cuts.length,
          savedTokens: prev.savedTokens + saved,
          rewriteTokens: prev.rewriteTokens + charged,
          drains: prev.drains + 1,
          updatedAt: new Date().toISOString(),
        });
      } catch {}
    }
    try { appendBoundedLog(join(dir, CUTS_NAME), `${lines.join("\n")}\n`, CUTS_LOG_MAX_BYTES); } catch {}
  });
  return charged;
}

export function recordHybridStats(dir, field, saved) {
  return withCutStatsLock(dir, () => {
    const prev = readCutStats(dir);
    return writeCutStats(dir, { ...prev, [field]: (prev[field] ?? 0) + 1,
      ingressSavedTokens: (prev.ingressSavedTokens ?? 0) + saved, updatedAt: new Date().toISOString() });
  });
}

export function recordCutStats(dir, { saved = 0, rewrite = 0 } = {}) {
  if (!(saved > 0)) return readCutStats(dir);
  return withCutStatsLock(dir, () => {
    const prev = readCutStats(dir);
    return writeCutStats(dir, {
      ...prev,
      cuts: prev.cuts + 1,
      savedTokens: prev.savedTokens + saved,
      rewriteTokens: prev.rewriteTokens + rewrite,
      updatedAt: new Date().toISOString(),
    });
  });
}

function validWindowsSid(sid) {
  if (typeof sid !== "string" || sid.length > 184 || sid.trim() !== sid ||
      !/^S-1-(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*)){1,15}$/.test(sid)) return false;
  const numbers = sid.slice(4).split("-").map(BigInt);
  return numbers[0] <= 0xffffffffffffn && numbers.slice(1).every((number) => number <= 0xffffffffn);
}

// Fixed code only: path/SID/kind are process environment DATA, never PowerShell
// source or command-line fragments. Full .NET Framework is supplied by the fixed
// System32 WindowsPowerShell v1.0 executable (Windows PowerShell 5.1).
const WINDOWS_ACL_SCRIPT = `
$ErrorActionPreference = 'Stop'
try {
  $path = [Environment]::GetEnvironmentVariable('DSH_SHADOW_ACL_PATH', 'Process')
  $kind = [Environment]::GetEnvironmentVariable('DSH_SHADOW_ACL_KIND', 'Process')
  $sidText = [Environment]::GetEnvironmentVariable('DSH_SHADOW_ACL_SID', 'Process')
  if ([String]::IsNullOrEmpty($path) -or ($kind -ne 'dir' -and $kind -ne 'file')) { throw 'Invalid target' }
  $userSid = [Security.Principal.SecurityIdentifier]::new($sidText)
  if ($userSid.Value -cne $sidText -or [Security.Principal.WindowsIdentity]::GetCurrent().User.Value -cne $sidText) { throw 'Invalid identity' }
  $attributes = [IO.File]::GetAttributes($path)
  if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Reparse target' }
  if ((($attributes -band [IO.FileAttributes]::Directory) -ne 0) -ne ($kind -eq 'dir')) { throw 'Wrong target kind' }
  $sids = @($sidText, 'S-1-5-18', 'S-1-5-32-544')
  $expected = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
  $inheritance = [Security.AccessControl.InheritanceFlags]::None
  if ($kind -eq 'dir') {
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $inheritance = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit
  } else {
    $acl = [Security.AccessControl.FileSecurity]::new()
  }
  # A NEW descriptor, not GetAccessControl + grant replacement: no old explicit
  # grant or deny can survive. Only Access is modified; owner/group/SACL are not.
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($sid in $sids) {
    if ($expected.Add($sid)) {
      $rule = [Security.AccessControl.FileSystemAccessRule]::new(
        [Security.Principal.SecurityIdentifier]::new($sid),
        [Security.AccessControl.FileSystemRights]::FullControl,
        $inheritance, [Security.AccessControl.PropagationFlags]::None,
        [Security.AccessControl.AccessControlType]::Allow)
      $acl.AddAccessRule($rule)
    }
  }
  if ($kind -eq 'dir') {
    [IO.Directory]::SetAccessControl($path, $acl)
    $actual = [IO.Directory]::GetAccessControl($path, [Security.AccessControl.AccessControlSections]::Access)
  } else {
    [IO.File]::SetAccessControl($path, $acl)
    $actual = [IO.File]::GetAccessControl($path, [Security.AccessControl.AccessControlSections]::Access)
  }
  if (!$actual.AreAccessRulesProtected -or !$actual.AreAccessRulesCanonical) { throw 'Unprotected DACL' }
  $rules = $actual.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
  if ($rules.Count -ne $expected.Count) { throw 'Unexpected ACE count' }
  foreach ($rule in $rules) {
    if (!$expected.Remove($rule.IdentityReference.Value) -or $rule.IsInherited -or
        $rule.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or
        $rule.FileSystemRights -ne [Security.AccessControl.FileSystemRights]::FullControl -or
        $rule.InheritanceFlags -ne $inheritance -or
        $rule.PropagationFlags -ne [Security.AccessControl.PropagationFlags]::None) { throw 'Unexpected ACE' }
  }
  if ($expected.Count -ne 0) { throw 'Missing ACE' }
  [Console]::Out.Write('DSH_SHADOW_ACL_OK')
  exit 0
} catch {
  # Never echo paths, identity output, or exception data into host logs.
  exit 1
}
`;

export function shadowAccessPlan(platform = process.platform, userSid = "", kind = "dir") {
  if (platform === "win32") {
    if (!validWindowsSid(userSid)) {
      throw new Error("spine: current Windows user SID is required");
    }
    if (kind !== "dir" && kind !== "file") throw new Error("spine: invalid shadow permission kind");

    return {
      kind: "acl",
      usesChmodOnly: false,
      replace: true,
      protected: true,
      inheritance: kind === "dir" ? ["ObjectInherit", "ContainerInherit"] : [],
      allow: [...new Set([userSid, "S-1-5-18", "S-1-5-32-544"])],
      rights: "FullControl",
    };
  }

  return {
    kind: "mode",
    usesChmodOnly: true,
    dirMode: 0o700,
    fileMode: 0o600,
  };
}

function verifyPosixShadowMode(mode, expected, kind) {
  if ((mode & 0o777n) !== BigInt(expected)) {
    const actual = (mode & 0o777n).toString(8).padStart(4, "0");
    const error = new Error(`spine: shadow ${kind} mode ${actual} did not match ${expected.toString(8).padStart(4, "0")}`);
    error.step = `${kind}-mode`;
    throw error;
  }
}

export function defaultShadowAccessRunner({
  path,
  kind,
  platform,
  execFile = execFileSync,
  env = process.env,
  allowSharedFileDisplacement = false,
} = {}) {
  if (platform !== "win32") {
    const plan = shadowAccessPlan(platform);
    const expected = kind === "dir" ? plan.dirMode : plan.fileMode;
    const before = accessEntry(path, kind);
    const displaced = () => {
      const err = new Error("spine: shadow permission target identity changed");
      if (kind === "file" && allowSharedFileDisplacement === true && !isShadowRootOwned()) {
        err.__shadowSharedFileDisplaced = true;
      }
      return err;
    };
    // Correctly protected paths need no open/chmod. Still verify the name,
    // object type, link count, identity and mode a second time before use.
    if ((before.mode & 0o7777n) === BigInt(expected)) {
      const after = accessEntry(path, kind);
      if (!sameAccessEntry(before, after)) throw displaced();
      verifyPosixShadowMode(after.mode, expected, kind);
      return true;
    }
    // On filesystems without btime, libuv can expose ctime as birthtime.
    // Keep a live descriptor across chmod so the inode cannot be recycled.
    // Never weaken the separate persistent identity / Windows ACL checks.
    const fd = openSync(before.canonical, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW |
      fsConstants.O_NONBLOCK | (kind === "dir" ? fsConstants.O_DIRECTORY : 0));
    try {
      const assertBound = (entry) => {
        const opened = fstatSync(fd, { bigint: true });
        const valid = kind === "dir" ? opened.isDirectory() : opened.isFile() && opened.nlink === 1n;
        if (!valid || !entry.identity || entry.canonical !== before.canonical ||
            entry.identity !== accessIdentity(opened)) {
          throw displaced();
        }
        return opened.mode;
      };
      const mode = assertBound(before);
      if ((mode & 0o7777n) !== BigInt(expected)) fchmodSync(fd, expected);
      const after = accessEntry(path, kind);
      verifyPosixShadowMode(assertBound(after), expected, kind);
      verifyPosixShadowMode(after.mode, expected, kind);
      return true;
    } finally {
      closeSync(fd);
    }
  }

  if (shadowAccessFused()) {
    const error = new Error("spine: shadow permission already failed");
    error.code = "ESHADOWACCESS";
    throw error;
  }

  let whoamiPath = "";
  let powershellPath = "";
  try {
    whoamiPath = win32Tool("whoami.exe", env);
    powershellPath = win32Tool("WindowsPowerShell\\v1.0\\powershell.exe", env);
  } catch (error) {
    tripFuse();
    throw error;
  }

  let sid = cachedSid;
  if (!sid) {
    let identity = "";
    try {
      identity = execFile(whoamiPath, ["/user", "/fo", "csv", "/nh"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 10000,
        maxBuffer: 65536,
      });
    } catch (error) {
      error.step = "whoami";
      error.__shadowAclExecFailed = true;
      tripFuse();
      throw error;
    }
    const match = String(identity ?? "").match(/^"(?:[^"\r\n]|"")*","(S-1-[\d-]+)"\s*$/);
    if (!match || !validWindowsSid(match[1])) {
      const error = new Error("spine: cannot determine current Windows user SID");
      error.step = "whoami";
      tripFuse();
      throw error;
    }
    sid = match[1];
    cachedSid = sid;
  }

  try {
    shadowAccessPlan("win32", sid, kind);
    const before = accessEntry(path, kind);
    // Also guard direct runner callers, including legacy files through aliases.
    lockedDirectory(kind === "dir" ? before : accessEntry(dirname(path), "dir"));
    const childEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
      !/^DSH_SHADOW_ACL_(PATH|KIND|SID)$/i.test(key)));
    Object.assign(childEnv, {
      DSH_SHADOW_ACL_PATH: before.canonical,
      DSH_SHADOW_ACL_KIND: kind,
      DSH_SHADOW_ACL_SID: sid,
    });
    let result;
    try {
      result = execFile(
        powershellPath,
        // Issue #67 reported a build that rejects -EncodedCommand after whoami.
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", WINDOWS_ACL_SCRIPT],
        { env: childEnv, encoding: "utf8", stdio: "pipe", windowsHide: true, timeout: 15000, maxBuffer: 65536 },
      );
    } catch (execError) {
      execError.__shadowAclExecFailed = true;
      throw execError;
    }
    if (String(result).trim() !== "DSH_SHADOW_ACL_OK") throw new Error("spine: shadow DACL verification not confirmed");
    const after = accessEntry(path, kind);
    if (!sameAccessEntry(before, after)) {
      const err = new Error("spine: shadow permission target identity changed");
      if (kind === "file" && allowSharedFileDisplacement === true && !isShadowRootOwned()) {
        err.__shadowSharedFileDisplaced = true;
      }
      throw err;
    }
    if (kind === "dir") {
      rememberLockedEntry(lockedDirs, after.absolute, after);
      rememberLockedEntry(lockedDirs, after.canonical, after);
    } else {
      rememberLockedEntry(lockedFiles, after.canonical, after);
    }
  } catch (error) {
    error.step = kind === "file" ? "file" : "dir";
    if (!isTransientShadowIoError(error) && error?.__shadowSharedFileDisplaced !== true) tripFuse();
    throw error;
  }

  return true;
}

export function tightenShadow(path, kind = "dir", access = {}) {
  const platform = access.platform ?? process.platform;
  const windows = platform === "win32" && !access.runner;
  if (windows && shadowAccessFused()) {
    const error = new Error("spine: shadow permission action failed; backup refused");
    error.code = "ESHADOWACCESS";
    throw error;
  }

  const runner = access.runner ?? ((action) => defaultShadowAccessRunner({
    ...action,
    execFile: access.execFile,
    env: access.env,
    allowSharedFileDisplacement: access.allowSharedFileDisplacement === true,
  }));

  try {
    if (windows) {
      if (kind === "dir" && shadowDirLocked(path)) return;
      if (kind === "file") {
        const parentLocked = shadowDirLocked(dirname(path));
        const current = accessEntry(path, kind);
        // A cached parent alone says nothing about an old file's explicit ACEs.
        const previous = lockedFiles.get(current.canonical);
        if (previous && sameAccessEntry(previous, current) && parentLocked) return;
      }
    }
    if (runner({ path, kind, platform, env: access.env, execFile: access.execFile }) !== true) {
      throw new Error("permission runner did not confirm success");
    }
  } catch (cause) {
    if (windows && !isTransientShadowIoError(cause) && cause?.__shadowSharedFileDisplaced !== true) tripFuse();
    const error = new Error(
      "spine: shadow permission action failed; backup refused",
      { cause },
    );
    error.code = "ESHADOWACCESS";
    error.step = cause?.step;
    throw error;
  }
}

export function ensureShadowDir(dir, access = {}) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  tightenShadow(dir, "dir", access);
  return dir;
}

export function ensureShadowDirIdentity(dir, access = {}) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const identity = directoryIdentity(dir);
  tightenShadow(dir, "dir", access);
  if (identity && directoryIdentity(dir) !== identity) {
    throw Object.assign(new Error("spine: shadow directory identity changed"), { code: "ESHADOWACCESS", step: "dir" });
  }
  return identity;
}

function openedShadowEntry(file, fd) {
  const entry = accessEntry(file, "file");
  const opened = fstatSync(fd, { bigint: true });
  if (!opened.isFile() || opened.nlink !== 1n || !entry.identity || entry.identity !== accessIdentity(opened)) {
    throw new Error("spine: shadow created file identity changed");
  }
  return { entry, mode: opened.mode };
}

export function shadowFileIdentity(file, fd) {
  try {
    return fd === undefined ? accessEntry(file, "file").identity : openedShadowEntry(file, fd).entry.identity;
  } catch {
    return "";
  }
}

export function tightenCreatedShadow(file, fd, access = {}, { remember = true, skipRunner = false } = {}) {
  const platform = access.platform ?? process.platform;
  const windows = platform === "win32" && !access.runner;
  const nativePosix = platform !== "win32" && !access.runner;
  try {
    // Only a file created under an already verified Windows parent inherits its DACL.
    const inherited = windows && !skipRunner && !shadowAccessFused() && shadowDirLocked(dirname(file));
    if (!skipRunner && !nativePosix && !inherited) tightenShadow(file, "file", access);
    const plan = nativePosix ? shadowAccessPlan(platform) : null;
    if (plan && !skipRunner) {
      openedShadowEntry(file, fd);
      fchmodSync(fd, plan.fileMode);
    }
    const { entry, mode } = openedShadowEntry(file, fd);
    if (plan) {
      verifyPosixShadowMode(mode, plan.fileMode, "file");
      verifyPosixShadowMode(accessEntry(dirname(file), "dir").mode, plan.dirMode, "dir");
    }
    if (remember && (skipRunner || inherited)) rememberLockedEntry(lockedFiles, entry.canonical, entry);
    return entry.identity;
  } catch (cause) {
    if (cause?.code === "ESHADOWACCESS") throw cause;
    // Do not trip the process-wide Windows ACL fuse for a post-publish
    // descriptor displacement under a shared guard (benign concurrent identical
    // metadata rename) or transient I/O errors during cache refresh.
    const benignSharedDisplace = skipRunner && !isShadowRootOwned() &&
      String(cause?.message || "").includes("identity changed");
    if (windows && !benignSharedDisplace && !isTransientShadowIoError(cause)) tripFuse();
    const error = new Error("spine: shadow permission action failed; backup refused", { cause });
    error.code = "ESHADOWACCESS";
    error.step = cause?.step || "file";
    throw error;
  }
}

export function discardShadowFiles(files, cause, unlink = unlinkSync) {
  const errors = [];

  for (const file of files) {
    if (rotationScope) {
      verifyRotationScope();
      const path = scopedFile(file, rotationScope.root);
      if (!path) throw coordinationError(new Error("cleanup outside shadow root"));
      rememberShadowParent(dirname(path));
    }
    try {
      unlink(file);
    } catch (error) {
      if (error?.code !== "ENOENT") errors.push(error);
    }
  }

  if (errors.length > 0) {
    const error = new AggregateError(
      [cause, ...errors],
      "spine: shadow write failed and cleanup failed",
    );
    error.code = cause?.code || "ESHADOWCLEANUP";
    throw error;
  }
}

function createPerWriterWxMarker(file, access, writeToken) {
  // Pre-open live-intent fence: signals an active linkless writer attempting
  // open("wx") so concurrent peers do not treat the file as unmarked. Stamps a
  // per-write token (w<48-hex>) unregistered when the write/capture finishes so
  // a failed marker unlink never wedges same-process retries or rotation.
  const marker = `${file}.wx-${process.pid}-${writeToken}-${randomBytes(4).toString("hex")}`;
  let wxFd = null;
  let wxCreated = false;
  let wxId = "";
  try {
    wxFd = openSync(marker, "wx", 0o600);
    wxCreated = true;
    wxId = shadowFileIdentity(marker, wxFd);
    wxId = tightenCreatedShadow(marker, wxFd, access) || wxId;
    try { fsyncSync(wxFd); } catch {}
    const opened = wxFd;
    wxFd = null;
    closeSync(opened);
    return { path: marker, identity: wxId || shadowFileIdentity(marker) };
  } catch (error) {
    if (wxFd !== null) { try { closeSync(wxFd); } catch {} }
    if (wxCreated) clearLinklessMarker(marker, wxId);
    throw error;
  }
}

function parseInodeIdentity(identity) {
  if (typeof identity !== "string") return null;
  const parts = identity.split(":");
  if (parts.length !== 3) return null;
  try {
    const dev = BigInt(parts[0]);
    const ino = BigInt(parts[1]);
    const birthtimeNs = BigInt(parts[2]);
    if (dev < 0n || ino <= 0n || birthtimeNs < 0n) return null;
    return { dev, ino, birthtimeNs };
  } catch {
    return null;
  }
}

function createPerWriterWxiMarkerForInfo(file, info, access, linklessDigest, onCreated = null, writeToken = "", pid = process.pid) {
  if (!linklessDigest || !Number.isInteger(linklessDigest.bytes) || !/^[0-9a-f]{64}$/.test(linklessDigest.sha256 || "")) {
    return null;
  }
  if (!info || info.ino <= 0n || info.dev < 0n || info.birthtimeNs < 0n) {
    return null;
  }
  // Bind the EXACT created destination inode (dev, ino, birthtimeNs) together
  // with the writer's intended (bytes, sha256) AFTER open("wx") succeeds and
  // BEFORE writing body bytes. Uses per-write token w<48-hex> so completion or
  // rollback immediately retires liveness even if marker unlink fails.
  const marker = `${file}.wxi-${pid}-${writeToken}-${info.dev.toString(16)}-${info.ino.toString(16)}-${info.birthtimeNs.toString(16)}-${linklessDigest.bytes}-${linklessDigest.sha256}-${randomBytes(4).toString("hex")}`;
  let wxiFd = null;
  let wxiCreated = false;
  let wxiId = "";
  try {
    wxiFd = openSync(marker, "wx", 0o600);
    wxiCreated = true;
    // Publish marker path to caller IMMEDIATELY after open("wx") succeeds so
    // any subsequent failure (tightenCreatedShadow / fsyncSync / closeSync)
    // still forces rollback to confirm .wxi-* is absent before unlinking file.
    onCreated?.({ path: marker, identity: "" });
    wxiId = shadowFileIdentity(marker, wxiFd);
    if (wxiId) onCreated?.({ path: marker, identity: wxiId });
    wxiId = tightenCreatedShadow(marker, wxiFd, access) || wxiId;
    if (wxiId) onCreated?.({ path: marker, identity: wxiId });
    fsyncSync(wxiFd);
    const opened = wxiFd;
    wxiFd = null;
    closeSync(opened);
    const finalId = wxiId || shadowFileIdentity(marker);
    onCreated?.({ path: marker, identity: finalId });
    return { path: marker, identity: finalId };
  } catch (error) {
    if (wxiFd !== null) { try { closeSync(wxiFd); } catch {} }
    if (wxiCreated) clearLinklessMarker(marker, wxiId);
    throw error;
  }
}

function createPerWriterWxiMarker(file, rawFd, access, linklessDigest, onCreated = null, writeToken = "") {
  const info = fstatSync(rawFd, { bigint: true });
  if (!info.isFile()) return null;
  return createPerWriterWxiMarkerForInfo(file, info, access, linklessDigest, onCreated, writeToken);
}

export function writeShadowFile(
  file,
  body,
  access = {},
  { exclusive = false, noLinklessFallback = false, trackLinklessMarker = false, keepLinklessMarker = false, linklessDigest = null, root, write = writeFileSync, unlink = unlinkSync, canRollbackPostPublish, onPublishedIdentity, onLinklessWriteToken } = {},
) {
  const dir = dirname(file);
  ensureShadowDir(dir, access);
  return withShadowRoot(root ?? shadowRootForDir(dir), () => {
    const path = scopedFile(file, rotationScope.root);
    if (!path) throw coordinationError(new Error("shadow file outside root scope"));
    writeShadowFileLocked(path, body, access, {
      exclusive,
      noLinklessFallback,
      trackLinklessMarker,
      keepLinklessMarker,
      linklessDigest,
      root: rotationScope.root,
      write,
      unlink,
      accessPath: file,
      canRollbackPostPublish,
      onPublishedIdentity,
      onLinklessWriteToken,
    });
    return file;
  });
}

function writeShadowFileLocked(file, body, access, { exclusive, noLinklessFallback, trackLinklessMarker, keepLinklessMarker, linklessDigest, root, write, unlink, accessPath, canRollbackPostPublish, onPublishedIdentity, onLinklessWriteToken }) {
  const dir = dirname(file);
  const canonicalFile = canonicalRawPinDir(file);
  const parentIdentity = rememberShadowParent(dir);

  // Always stage the body in a private temporary file. Publishing the final
  // name only after the bytes are flushed prevents readers from observing a
  // half-written raw or meta file after a process interruption.
  const target = join(
    dir,
    `.${basename(file)}-${randomBytes(8).toString("hex")}.tmp`,
  );

  let fd = null;
  let created = false;
  let published = false;
  let usedLinkless = false;
  let wxWriteToken = "";
  let retainWriteToken = false;
  let wxMarkerPath = "";
  let wxMarkerIdentity = "";
  let wxiMarkerPath = "";
  let wxiMarkerIdentity = "";
  let rawDescriptorInfo = null;
  let protectedPath = target;
  let stagedIdentity = "";
  let publishedIdentity = "";

  try {
    fd = openSync(target, "wx", 0o600);
    created = true;
    stagedIdentity = shadowFileIdentity(target, fd);

    verifyRotationScope();
    if (parentIdentity && directoryIdentity(dir) !== parentIdentity) {
      retireRotationScope();
      throw coordinationError(new Error("shadow session directory identity changed"));
    }
    // Confirm ACL/mode before any secret bytes are written to the staged file.
    stagedIdentity = tightenCreatedShadow(target, fd, access) || stagedIdentity;
    rememberShadowParent(dir);
    // Full replacement bytes are a conservative charge, even for overwrites,
    // partial writes and failed cleanup. Metadata/owner/stats are not capacity.
    if (shadowUsage && isPluginShadowName(basename(file))) {
      shadowUsage.bytes += typeof body === "string" ? Buffer.byteLength(body, "utf8") : body.byteLength;
    }
    write(fd, body);
    fsyncSync(fd);

    // Atomic no-overwrite publication for exclusive files (raw backups and
    // cut/official backups): publish via linkSync so concurrent writers under a
    // non-exclusive lock can never replace each other's published body. Fall
    // back to O_CREAT|O_EXCL (open "wx") only on filesystems without hardlinks.
    if (exclusive) {
      let linked = false;
      try {
        linkSync(target, file);
        linked = true;
      } catch (error) {
        if (error?.code === "EEXIST") throw error;
        if (noLinklessFallback || !LINK_UNSUPPORTED_CODES.has(error?.code)) {
          throw error;
        }
      }
      if (linked) {
        try {
          unlink(target);
        } catch (unlinkError) {
          // If removing the staging temp link fails after linkSync, roll back
          // the published destination link we created so retries are not
          // blocked by a stranded nlink=2 file.
          try {
            const st = lstatSync(file, { bigint: true });
            const op = fstatSync(fd, { bigint: true });
            if (st.isFile() && st.nlink === 2n && st.dev === op.dev && st.ino === op.ino) {
              unlink(file);
            }
          } catch {}
          throw unlinkError;
        }
        protectedPath = file;
        publishedIdentity = stagedIdentity;
      } else {
        // Linkless filesystem fallback: renameSync would overwrite a concurrent
        // writer's verified file. Remove the staging temp, publish a durable
        // per-file .wx marker BEFORE open("wx") when requested (so peers with
        // different hardlink permissions can never mistake an open("wx") prefix
        // for an atomic hardlink), then publish via O_CREAT|O_EXCL.
        usedLinkless = true;
        stagedIdentity = shadowFileIdentity(target, fd) || stagedIdentity;
        const stagedFd = fd;
        fd = null;
        closeSync(stagedFd);
        try {
          unlink(target);
        } catch (unlinkErr) {
          // Retry removal via discardShadowFiles so a transient one-shot EIO
          // does not strand a full staging body outside rotation accounting.
          if (stagedIdentity && shadowFileIdentity(target) === stagedIdentity) {
            discardShadowFiles([target], unlinkErr, unlink);
          }
          created = false;
          throw unlinkErr;
        }
        created = false;
        releaseLockedFile(target);
        if (trackLinklessMarker) {
          const token = `w${randomBytes(24).toString("hex")}`;
          if (!registerActiveLinklessWrite(token)) {
            throw coordinationError(new Error("shadow active linkless write table is saturated"));
          }
          wxWriteToken = token;
          onLinklessWriteToken?.(token);
          const marker = createPerWriterWxMarker(file, access, token);
          wxMarkerPath = marker.path;
          wxMarkerIdentity = marker.identity;
        }
        fd = openSync(file, "wx", 0o600);
        protectedPath = file;
        created = true;
        let rawDescriptorIdentity = "";
        try {
          const st = fstatSync(fd, { bigint: true });
          if (st.isFile() && st.nlink === 1n && st.ino > 0n && st.dev >= 0n && st.birthtimeNs >= 0n) {
            rawDescriptorInfo = { dev: st.dev, ino: st.ino, birthtimeNs: st.birthtimeNs };
            rawDescriptorIdentity = accessIdentity(st);
          }
        } catch {}
        publishedIdentity = shadowFileIdentity(file, fd) || rawDescriptorIdentity;
        verifyRotationScope();
        if (parentIdentity && directoryIdentity(dir) !== parentIdentity) {
          retireRotationScope();
          throw coordinationError(new Error("shadow session directory identity changed"));
        }
        publishedIdentity = tightenCreatedShadow(file, fd, access) || publishedIdentity;
        rememberShadowParent(dir);
        if (trackLinklessMarker && linklessDigest) {
          const wxi = createPerWriterWxiMarker(file, fd, access, linklessDigest, ({ path, identity }) => {
            if (path) wxiMarkerPath = path;
            if (identity) wxiMarkerIdentity = identity;
          }, wxWriteToken);
          if (wxi) {
            wxiMarkerPath = wxi.path;
            wxiMarkerIdentity = wxi.identity;
          }
        }
        // Mark published BEFORE write(fd, body) once ACL/mode & inode-bound marker pass.
        published = true;
        if (publishedIdentity) {
          onPublishedIdentity?.(publishedIdentity, {
            linkless: true,
            wxMarkerPath,
            wxMarkerIdentity,
            wxiMarkerPath,
            wxiMarkerIdentity,
          });
        }
        write(fd, body);
        fsyncSync(fd);
      }
    } else {
      renameSync(target, file);
      protectedPath = file;
      publishedIdentity = stagedIdentity;
    }
    if (!published) {
      published = true;
      if (publishedIdentity) {
        onPublishedIdentity?.(publishedIdentity, {
          linkless: usedLinkless,
          wxMarkerPath,
          wxMarkerIdentity,
          wxiMarkerPath,
          wxiMarkerIdentity,
        });
      }
    }
    // staging 临时名一次性且永不复用：发布后其锁表条目已成死重，随 rename 同步
    // 释放，避免每次保存向 lockedFiles 残留一个永不复用的条目。
    releaseLockedFile(target);
    if (basename(file) !== DECISIONS_NAME) {
      decisionRotationAt.delete(rotationScope.root);
      decisionUsageBytes.delete(rotationScope.root);
      decisionUsageMtime.delete(rotationScope.root);
    }

    // Keep the caller's spelling for the permission cache/runner. The opened
    // descriptor and the final path now refer to the same published object.
    tightenCreatedShadow(file, fd, access, { skipRunner: true });

    const opened = fd;
    fd = null;
    closeSync(opened);
    if (!keepLinklessMarker) {
      if (wxiMarkerPath) clearLinklessMarker(wxiMarkerPath, wxiMarkerIdentity);
      if (wxMarkerPath) clearLinklessMarker(wxMarkerPath, wxMarkerIdentity);
    }
    retainWriteToken = Boolean(keepLinklessMarker && typeof onLinklessWriteToken === "function");
    return file;
  } catch (error) {
    const identity = (fd !== null ? shadowFileIdentity(protectedPath, fd) : "") ||
      (protectedPath === target ? stagedIdentity : publishedIdentity);
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }

    let sameParent = false;
    try { sameParent = !parentIdentity || directoryIdentity(dir) === parentIdentity; } catch {}
    let rollbackError = null;
    let wxiRemoved = false;
    let fileUnlinked = false;
    // Never unlink a file that has already been published (renameSync/linkSync/
    // exclusive write started) unless the caller explicitly permits rolling
    // back an un-committed pre-metadata raw file or pre-checkpoint cut file.
    if (created && (!published || canRollbackPostPublish?.({ linkless: usedLinkless }) === true)) {
      // Confirm rotation scope BEFORE removing .wxi-* so a broken scope never
      // deletes a valid .wxi-* right before discardShadowFiles aborts.
      let scopeValid = true;
      try { verifyRotationScope(); } catch { scopeValid = false; }
      if (scopeValid) {
        // Remove inode-bound .wxi marker BEFORE unlinking file so the inode can
        // never be freed and reused while a .wxi marker referencing it survives.
        let wxiCleared = true;
        if (wxiMarkerPath && sameParent) {
          clearLinklessMarker(wxiMarkerPath, wxiMarkerIdentity);
          wxiCleared = pathDefinitelyAbsent(wxiMarkerPath);
          if (wxiCleared) wxiRemoved = true;
        }
        // Do not unlink through a replacement directory after a failed write.
        if (sameParent && wxiCleared && identity && shadowFileIdentity(protectedPath) === identity) {
          try {
            discardShadowFiles([protectedPath], error, unlink);
            if (protectedPath === file) fileUnlinked = true;
          } catch (discardErr) {
            rollbackError = discardErr;
          }
        } else shadowUsage = null;
      } else {
        shadowUsage = null;
      }
    }
    // If a linkless raw write with linklessDigest created file via open("wx")
    // and rollback did NOT unlink file, preserve inode certification both on
    // disk (best-effort when .wxi-* is not positively verified surviving) AND
    // in STRANDED_WXI on shadowRawPinBus keyed by (wxWriteToken, canonicalFile,
    // publishedIdentity) so subsequent failed rotateShadow unlinks or transient
    // lstatSync EIO never strand an uncertified partial file. Never register
    // STRANDED_WXI after fileUnlinked === true (freed inode).
    if (created && usedLinkless && trackLinklessMarker && linklessDigest &&
        publishedIdentity && wxWriteToken && !fileUnlinked && !pathDefinitelyAbsent(file)) {
      const survivingWxiId = wxiMarkerPath && !wxiRemoved ? shadowFileIdentity(wxiMarkerPath) : "";
      const hasSurvivingWxi = Boolean(survivingWxiId && (!wxiMarkerIdentity || survivingWxiId === wxiMarkerIdentity));
      if (!hasSurvivingWxi && sameParent && rawDescriptorInfo) {
        let canRestoreDisk = false;
        try {
          verifyRotationScope();
          canRestoreDisk = shadowFileIdentity(file) === publishedIdentity;
        } catch {}
        if (canRestoreDisk) {
          try {
            createPerWriterWxiMarkerForInfo(
              file,
              rawDescriptorInfo,
              access,
              linklessDigest,
              null,
              wxWriteToken,
            );
          } catch {}
        }
      }
      registerStrandedWxi(wxWriteToken, canonicalFile, publishedIdentity, linklessDigest);
    }
    if (rollbackError) throw rollbackError;
    // Clean up our per-file .wx marker ONLY when we never created file or
    // after file is confirmed unlinked/absent (never expose an unguarded open("wx") file).
    if (wxMarkerPath && sameParent && (!created || fileUnlinked || pathDefinitelyAbsent(file))) {
      clearLinklessMarker(wxMarkerPath, wxMarkerIdentity);
    }
    throw error;
  } finally {
    if (wxWriteToken && !retainWriteToken) {
      unregisterActiveLinklessWrite(wxWriteToken);
      wxWriteToken = "";
    }
  }
}

export function writeShadowOwner(dir, access = {}, root, { exclusive = false, noLinklessFallback = false } = {}) {
  return writeShadowFile(
    join(dir, "owner"),
    String(process.pid),
    access,
    {
      root,
      exclusive,
      noLinklessFallback,
      canRollbackPostPublish: ({ linkless } = {}) => exclusive && linkless === true,
    },
  );
}

export function shadowMaxBytes(env = process.env) {
  const bytes = Number(env.SPINE_SHADOW_MAX_BYTES);
  if (Number.isFinite(bytes) && bytes > 0) return Math.floor(bytes);
  const mb = Number(env.SPINE_SHADOW_MAX_MB);
  if (Number.isFinite(mb) && mb > 0) return Math.floor(mb * 1024 * 1024);
  return 256 * 1024 * 1024;
}

function readSessionKey(file) {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(240);
    const count = readSync(fd, buf, 0, buf.length, 0);
    const line = buf.subarray(0, count).toString("utf8").split("\n")[0] || "";
    return SESSION_MARK.exec(line)?.[1] || "";
  } catch {
    return "";
  } finally {
    closeSync(fd);
  }
}

export function listPluginShadows(dir, {
  readdir = readdirSync,
  stat = statSync,
  onError,
  includeSessionKey = true,
} = {}) {
  let names = [];
  try {
    names = readdir(dir);
  } catch {
    onError?.();
    return [];
  }
  const files = [];
  for (const name of names) {
    if (!isPluginShadowName(name)) continue;
    const path = resolve(dir, name);
    try {
      const info = stat(path);
      if (!info.isFile()) continue;
      files.push({
        name,
        path,
        size: info.size,
        mtimeMs: info.mtimeMs,
        sessionKey: includeSessionKey ? readSessionKey(path) : "",
      });
    } catch { onError?.(); }
  }
  return files;
}

function byAge(left, right) {
  return left.mtimeMs - right.mtimeMs || left.name.localeCompare(right.name);
}

export function listShadowEntries(dir, alive = processAlive, {
  readdir = readdirSync,
  stat = statSync,
  onError,
  includeSessionKey = false,
} = {}) {
  const entries = [];
  let names = [];
  try {
    names = readdir(dir, { withFileTypes: true });
  } catch {
    onError?.();
    return entries;
  }
  for (const entry of names) {
    if (entry.name === ROTATION_LOCK) continue;
    const path = resolve(dir, entry.name);
    if (entry.isFile() && isPluginShadowName(entry.name)) {
      try {
        const info = stat(path);
        entries.push({
          name: entry.name,
          path,
          size: info.size,
          mtimeMs: info.mtimeMs,
          sessionKey: "",
          legacy: true,
          live: false,
        });
      } catch { onError?.(); }
      continue;
    }
    if (!entry.isDirectory()) continue;
    const owner = ownerPid(path);
    let live = owner === null;
    if (owner > 0) {
      try { live = alive(owner) !== false; } catch { live = true; }
    }
    for (const file of listPluginShadows(path, { readdir, stat, onError, includeSessionKey })) {
      // The directory and its owner define deletion authority. Raw tool output
      // is untrusted data and may itself start with a spine-session marker.
      entries.push({ ...file, legacy: false, live, sessionKey: entry.name });
    }
  }
  return entries;
}

// 先删根目录旧文件，再删死会话，最后才删当前会话的旧文件。
// 当前卡片和这次引用的原文路径受保护。删不掉且仍然超限时返回 ok:false。
// Delete legacy root files, then dead sessions, then old files of this session.
// Protect the current card and cited raw paths. If unlink fails and the cap is still exceeded, ok is false.
export function rotateShadow(options) {
  return withShadowRoot(options.dir, () => rotateShadowLocked(options));
}

// Complete backup transaction used by both the synchronous compatibility API
// and the optional root-writer worker. The rotation lock stays held from the
// full reconcile through ACL-protected body publication; callers must not move
// only the scan to a worker and release the lock before the write.
export function saveShadowTransaction({
  shadow,
  file,
  body,
  reserveBytes = 0,
  required = false,
  protectPaths = [],
  sessionKey = "default",
  cap,
  access = {},
  rotationIO = {},
} = {}) {
  ensureShadowDir(shadow, access);
  const dir = sessionDir(shadow, sessionKey);
  ensureShadowDir(dir, access);
  return withShadowRoot(shadow, () => {
    const owner = join(dir, "owner");
    const ownerExisted = existsSync(owner);
    const isPendingBackup = PENDING_BACKUP_NAME_RE.test(basename(file));
    const keepPendingMarker = rotationIO?.markPendingCut === true;
    let ownerWritten = false;
    let ownerIdentity = "";
    let pendingCreated = null;
    let pendingRegistered = false;
    let bodyWritten = false;
    const assertDestinationAbsent = () => {
      const destPath = scopedFile(file, rotationScope.root);
      if (!destPath) return;
      let exists = false;
      try {
        lstatSync(destPath);
        exists = true;
      } catch (error) {
        if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") exists = true;
      }
      if (exists) {
        throw Object.assign(new Error("EEXIST: shadow destination or pending marker already exists"), { code: "EEXIST" });
      }
    };
    const cleanupOwnedPending = () => {
      if (!pendingCreated) return;
      const owned = pendingCreated;
      pendingCreated = null;
      try {
        const info = lstatSync(owned.path, { bigint: true });
        if (info.isFile() && info.nlink === 1n && shadowFileIdentity(owned.path) === owned.identity) {
          unlinkSync(owned.path);
        }
      } catch {}
    };
    try {
      // Fail closed AND reserve the cut/official destination BEFORE writing
      // session owner or rotating so a contending loser never overwrites the
      // winner's session owner or reclaims older backups.
      if (isPendingBackup) {
        assertDestinationAbsent();
        const pendingPath = scopedFile(`${file}.pending`, rotationScope.root);
        if (pendingPath) {
          let exists = false;
          try {
            lstatSync(pendingPath);
            exists = true;
          } catch (error) {
            if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") exists = true;
          }
          if (exists) {
            throw Object.assign(new Error("EEXIST: shadow destination or pending marker already exists"), { code: "EEXIST" });
          }
        }
        pendingRegistered = registerLivePendingBackup(file);
        if (!pendingRegistered) {
          throw coordinationError(new Error("shadow live-pending registration table is saturated"));
        }
        pendingCreated = markCutPendingLocked(file);
        assertDestinationAbsent();
      }
      if (isShadowRootOwned()) {
        writeShadowOwner(dir, access, shadow);
        ownerWritten = true;
        ownerIdentity = shadowFileIdentity(owner);
      } else {
        claimSharedSessionOwner(dir, access, shadow);
      }
      const incoming = Buffer.byteLength(body) + reserveBytes;
      if (!Number.isSafeInteger(reserveBytes) || reserveBytes < 0 || (reserveBytes && incoming > cap))
        throw new Error("spine: invalid shadow reservation");
      const rotation = rotateShadow({
        access,
        ...rotationIO,
        protectCurrentRawAfterSeq: Number.isSafeInteger(rotationIO?.protectCurrentRawAfterSeq)
          ? rotationIO.protectCurrentRawAfterSeq
          : readSessionRawPinSeq(dir),
        protectCurrentRawPinRing: Number.isSafeInteger(rotationIO?.protectCurrentRawPinRing)
          ? rotationIO.protectCurrentRawPinRing
          : readRawPinRingCursor(),
        protectCurrentRawPinBusId: typeof rotationIO?.protectCurrentRawPinBusId === "string" && rotationIO.protectCurrentRawPinBusId
          ? rotationIO.protectCurrentRawPinBusId
          : shadowRawPinBusId(),
        dir: shadow,
        incomingBytes: incoming,
        protectPath: file,
        protectPaths,
        sessionKey,
        cap,
      });
      if (!rotation.ok) {
        cleanupOwnedPending();
        if (rotation.reason === "retry-main-thread-reclaim") {
          return { ok: false, skipped: true, reason: "retry-main-thread-reclaim", rotation };
        }
        if (rotation.reason) {
          const incomplete = rotation.reason === "scan-incomplete";
          const error = Object.assign(new Error(incomplete
            ? "spine: shadow capacity scan is incomplete; backup refused; leaving the span"
            : "spine: shadow capacity measurement is invalid; backup refused; leaving the span"), {
            code: incomplete ? "ESHADOWSCAN" : "ESHADOWMETER",
          });
          if (required) throw error;
          return { ok: false, skipped: true, reason: rotation.reason, rotation };
        }
        if (required) throw new Error("spine: shadow backup is full; leaving the span");
        return { ok: false, skipped: true, reason: "full", rotation };
      }
      writeShadowFile(file, body, access, {
        root: shadow,
        exclusive: isPendingBackup || HYBRID_NAME.test(basename(file)),
        ...(isPendingBackup ? { canRollbackPostPublish: () => true } : {}),
      });
      bodyWritten = true;
      if (!existsSync(file)) throw new Error("spine: shadow backup was not written");
      if (isPendingBackup) {
        noteTouchedSessionRaw(dir, basename(file));
        if (!keepPendingMarker) cleanupOwnedPending();
      }
      return { ok: true, file, rotation };
    } catch (error) {
      if (!bodyWritten) {
        if (!existsSync(file)) cleanupOwnedPending();
        else if (pendingCreated) {
          try { markCutOrphanedLocked(file); } catch {}
        }
      }
      // Never delete the session owner under a non-exclusive lock, on EEXIST
      // contention, or if another writer replaced the owner inode.
      if (ownerWritten && !ownerExisted && rotationScope.guard?.owned === true &&
          error?.code !== "EEXIST" && ownerIdentity && shadowFileIdentity(owner) === ownerIdentity) {
        discardShadowFiles([owner], error);
      }
      throw error;
    } finally {
      if (pendingRegistered) unregisterLivePendingBackup(file);
    }
  });
}

function rotationTime(now) {
  try {
    const value = now();
    return Number.isFinite(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

// The body and the JSON commit record expire together. Keep the age order
// of the first eligible member; never pull a protected partner into the list.
function archiveCandidates(files, candidates) {
  const byPath = new Map(files.filter((f) => HYBRID_NAME.test(f.name)).map((f) => [f.path, f]));
  const pending = new Set(candidates);
  const ordered = [];
  const follows = new Map();
  for (const f of candidates) {
    if (!pending.delete(f)) continue;
    if (byPath.has(f.path)) {
      const suffix = f.name.endsWith(".json") ? (f.name.startsWith("fold-") ? ".txt" : ".raw") : ".json";
      const other = byPath.get(f.path.slice(0, f.path.lastIndexOf(".")) + suffix);
      if (other) {
        if (!pending.delete(other)) continue;
        ordered.push(f, other);
        follows.set(other, f);
        continue;
      }
    }
    ordered.push(f);
  }
  return { ordered, follows };
}

function rotateShadowLocked({
  incomingBytes, protectPath, protectPaths = [], sessionKey, cap,
  protectCurrentRawSince, protectCurrentRawAfterSeq, protectCurrentRawPinRing,
  protectCurrentRawPinBusId, keepLegacyCuts = false, access = {},
  unlink = unlinkSync, alive = processAlive, readdir = readdirSync, stat = statSync,
  now = () => performance.now(),
}) {
  const { root, identity, exclusive } = rotationScope;
  const low = Math.floor(cap * 0.8);
  const oversize = incomingBytes > cap;
  const cached = shadowUsage;
  const observed = exclusive ? rotationTime(now) : null;
  const validTime = observed !== null && (!cached || observed >= cached.lastObservedAt);
  if (exclusive && cached?.cap === cap && validTime && observed >= cached.calibratedAt &&
      observed - cached.calibratedAt < USAGE_MAX_AGE_MS && Number.isSafeInteger(cached.bytes) &&
      Number.isSafeInteger(incomingBytes) && incomingBytes >= 0 && !oversize && cached.bytes + incomingBytes < low) {
    cached.lastObservedAt = observed;
    return { ok: true, deleted: 0, freed: 0, used: cached.bytes, cap, oversize: false, failed: false, estimated: true };
  }
  shadowUsage = null;
  let complete = true;
  const files = listShadowEntries(root, alive, { readdir, stat, onError() { complete = false; } });
  const protect = new Set([protectPath, ...protectPaths].filter(Boolean).map((path) => {
    try { return join(realDirectory(dirname(path)), basename(path)); } catch { return resolve(path); }
  }));
  const current = sanitizeSessionKey(sessionKey);
  const sessionPath = join(root, current);
  const sharedOverlap = rotationScope.guard?.owned === false;
  const recoveredOwner = sharedOverlap && rotationScope.guard?.record?.id ? rotationScope.guard.record.id : "";
  // Only sweep standalone .pending markers under an exclusive lock; under a
  // non-exclusive shared/recovered lock, unlinking a marker by pathname can
  // race with a concurrent writer creating a fresh live marker at that path.
  if (!sharedOverlap && readdir === readdirSync && unlink === unlinkSync) {
    sweepOrphanPendingSidecarsLocked(root, sessionPath, current, alive, sharedOverlap, recoveredOwner, protect);
  }
  let used = files.reduce((sum, file) => sum + file.size, 0);
  const validBytes = [used, incomingBytes, cap].every(Number.isSafeInteger) && used >= 0 && incomingBytes >= 0 && cap > 0;
  // Missing entries make used a lower bound, never evidence of free space.
  // Refuse before deletion as well: a partial scan cannot establish a safe
  // rotation, even when the incoming backup qualifies for the oversize rule.
  if (!complete) {
    return { ok: false, deleted: 0, freed: 0, used, cap, oversize, failed: true, reason: "scan-incomplete" };
  }
  if (!validBytes) {
    return { ok: false, deleted: 0, freed: 0, used, cap, oversize, failed: true, reason: "invalid-measurement" };
  }
  const publishUsage = () => {
    if (!exclusive || !validTime) return;
    const completed = rotationTime(now);
    if (completed === null || completed < observed) return;
    shadowUsage = { root, identity, cap, bytes: used, calibratedAt: completed, lastObservedAt: completed };
  };
  if (!oversize && used + incomingBytes <= cap) {
    publishUsage();
    return { ok: true, deleted: 0, freed: 0, used, cap, oversize: false, failed: false };
  }
  const legacy = [];
  const dead = [];
  const mine = [];
  const checkRawPins = Number.isSafeInteger(protectCurrentRawAfterSeq);
  const checkPinRing = Number.isSafeInteger(protectCurrentRawPinRing);
  const pinState = checkRawPins ? readRawPins(sessionPath) : null;
  for (const file of files) {
    // Under a non-exclusive shared/recovered lock, never unlink per-session
    // files or current spine-decisions.jsonl: a concurrent writer can write or
    // replace those paths between liveness checks and unlink(path). Only legacy
    // root-level backup files may be reclaimed without an exclusive guard.
    if (sharedOverlap && (!file.legacy || file.name === DECISIONS_NAME)) continue;
    if (protect.has(file.path) || isLiveInProcessPendingBackup(file.path)) continue;
    let pendingState = null;
    if (PENDING_BACKUP_NAME_RE.test(file.name)) {
      pendingState = readPendingCutSidecar(file.path, alive, recoveredOwner);
      if (pendingState === "inflight" || pendingState === "unknown") continue;
    }
    if (file.sessionKey === current) {
      // An ingress pointer can be the only copy remaining on the surface.
      // Current-session archive pairs are immutable until the session retires.
      if (HYBRID_NAME.test(file.name)) continue;
      // Reconcile under the lock. Protect any current-session backup (raw, cut,
      // or official) touched or published after the caller's dispatch cursor so a
      // queued save can never delete a freshly flushed cut or late raw reuse.
      if (checkPinRing && isBackupTouchedSinceCursor(sessionPath, file.name, protectCurrentRawPinRing, protectCurrentRawPinBusId)) continue;
      if (file.name.startsWith("raw-")) {
        if (sharedOverlap) continue;
        if (rawPinnedByLedger(pinState, file.name, protectCurrentRawAfterSeq, sessionPath)) continue;
        if (Number.isFinite(protectCurrentRawSince) &&
            (!Number.isFinite(file.mtimeMs) || file.mtimeMs >= protectCurrentRawSince)) continue;
      }
      if (pendingState !== null && keepLegacyCuts && CUT_BACKUP_NAME_RE.test(file.name) && pendingState !== "orphan") {
        continue;
      }
    } else if (!file.legacy) {
      // Under a non-exclusive shared/recovered lock, never reclaim sibling
      // session files: the sibling could revive between the owner check and unlink.
      if (sharedOverlap || file.live || sessionDirLive(dirname(file.path), alive)) continue;
    }
    if (file.legacy) legacy.push(file);
    else if (file.sessionKey === current) mine.push(file);
    else dead.push(file);
  }
  legacy.sort(byAge);
  dead.sort(byAge);
  mine.sort(byAge);
  const { ordered, follows } = archiveCandidates(files, [...legacy, ...dead, ...mine]);
  // Do not evict anything when even deleting every candidate would leave
  // too little room. The 80% target is only a preference, not a hard limit.
  if (!oversize && used - ordered.reduce((sum, f) => sum + f.size, 0) > cap - incomingBytes) {
    return { ok: false, deleted: 0, freed: 0, used, cap, oversize: false, failed: false };
  }
  if (workerData?.spineWorker === 1 && checkRawPins) {
    // Managed worker threads never unlink current-session raw-* files off-thread,
    // eliminating the final-unlink TOCTOU against concurrent main-thread
    // session/event delivery. If reclaiming current-session raw-* files is needed,
    // hand back to the main thread for a single-threaded atomic save transaction.
    let projectedUsed = used;
    let wouldUnlinkCurrentRaw = false;
    for (const file of ordered) {
      if (!oversize && projectedUsed + incomingBytes <= low && !follows.has(file)) break;
      if (file.sessionKey === current && file.name.startsWith("raw-")) {
        wouldUnlinkCurrentRaw = true;
        break;
      }
      projectedUsed -= file.size;
    }
    if (wouldUnlinkCurrentRaw) {
      return {
        ok: false,
        deleted: 0,
        freed: 0,
        used,
        cap,
        oversize,
        failed: false,
        reason: "retry-main-thread-reclaim",
      };
    }
  }
  let deleted = 0;
  let freed = 0;
  let failed = false;
  let lastRemoved;
  for (const file of ordered) {
    if (follows.has(file)) {
      if (follows.get(file) !== lastRemoved) continue;
    } else if (!oversize && used + incomingBytes <= low) break;
    if (sharedOverlap && (!file.legacy || file.name === DECISIONS_NAME)) continue;
    if (isLiveInProcessPendingBackup(file.path)) continue;
    if (PENDING_BACKUP_NAME_RE.test(file.name)) {
      const pendingState = readPendingCutSidecar(file.path, alive, recoveredOwner);
      if (pendingState === "inflight" || pendingState === "unknown") continue;
    }
    if (file.sessionKey === current) {
      if (checkPinRing && isBackupTouchedSinceCursor(sessionPath, file.name, protectCurrentRawPinRing, protectCurrentRawPinBusId)) continue;
      if (file.name.startsWith("raw-")) {
        if (sharedOverlap) continue;
        // Enforce managed-worker raw-unlink restriction at the actual unlink
        // boundary as well (not just in pre-loop projection), so skipping an
        // earlier non-raw file mid-loop can never advance to a worker raw unlink.
        if (workerData?.spineWorker === 1 && checkRawPins) {
          return {
            ok: false,
            deleted,
            freed,
            used,
            cap,
            oversize,
            failed: false,
            reason: "retry-main-thread-reclaim",
          };
        }
      }
    } else if (!file.legacy) {
      // Re-verify sibling session owner is still dead right before unlinking,
      // and never unlink sibling files under a non-exclusive shared/recovered lock.
      if (sharedOverlap || sessionDirLive(dirname(file.path), alive)) continue;
    }
    let rawMarkers = null;
    const attemptedWxiMarkers = [];
    const rawFileIdentity = file.name.startsWith("raw-") ? shadowFileIdentity(file.path) : "";
    const restoreRemovedWxi = () => {
      if (!attemptedWxiMarkers.length || !rawFileIdentity) return;
      const canonicalPath = canonicalRawPinDir(file.path);
      let scopeOk = false;
      try { verifyRotationScope(); scopeOk = true; } catch {}
      const stillSameInode = scopeOk && shadowFileIdentity(file.path) === rawFileIdentity;
      const info = stillSameInode ? parseInodeIdentity(rawFileIdentity) : null;
      for (const m of attemptedWxiMarkers) {
        if (m.expectedInode !== rawFileIdentity) continue;
        const digest = { bytes: m.expectedBytes, sha256: m.expectedSha256 };
        if (m.pid === process.pid && m.token?.startsWith("w")) {
          registerStrandedWxi(m.token, canonicalPath, rawFileIdentity, digest);
        }
        if (info && m.pid && m.token && !shadowFileIdentity(m.path)) {
          try {
            createPerWriterWxiMarkerForInfo(file.path, info, access, digest, null, m.token, m.pid);
          } catch {}
        }
      }
    };
    if (file.name.startsWith("raw-") && existsSync(dirname(file.path))) {
      rawMarkers = inspectLinklessMarkers(dirname(file.path), file.path, alive);
      if (rawMarkers.state === "live") continue;
      if (rawMarkers.state === "dead") {
        const hasWxi = rawMarkers.deadMarkers.some((m) => m.expectedInode !== null);
        if (hasWxi && !rawFileIdentity && !pathDefinitelyAbsent(file.path)) continue;
        let allWxiRemoved = true;
        for (const m of rawMarkers.deadMarkers) {
          if (m.expectedInode === null) continue;
          attemptedWxiMarkers.push(m);
          if (unlink === unlinkSync) clearLinklessMarker(m.path, m.identity);
          else {
            try { unlink(m.path); } catch {}
            releaseLockedFile(m.path);
          }
          if (!pathDefinitelyAbsent(m.path)) allWxiRemoved = false;
        }
        // Never unlink raw-*.txt while a .wxi-* marker referencing its inode
        // survives on disk (prevents freed inode reuse under coarse birthtimeNs).
        if (!allWxiRemoved) {
          restoreRemovedWxi();
          continue;
        }
      }
    }
    try {
      unlink(file.path);
    } catch (error) {
      if (error?.code !== "ENOENT") {
        restoreRemovedWxi();
        failed = true;
        break;
      }
    }
    // 文件已被删除（或本就 ENOENT）：同步释放其锁表条目，使锁表随 rotation
    // 收敛而不是只增不减。unlink 失败（文件仍在盘上）时不会走到这里。
    releaseLockedFile(file.path);
    used -= file.size;
    freed += file.size;
    deleted += 1;
    lastRemoved = file;
    if (file.name.startsWith("raw-")) {
      if (rawMarkers?.state === "dead") clearStrandedWxi(rawMarkers.deadMarkers);
      if (rawFileIdentity) clearStrandedWxiByPathInode(file.path, rawFileIdentity);
      try {
        unlink(`${file.path}.meta.json`);
      } catch {}
      if (rawMarkers?.state === "dead") {
        for (const m of rawMarkers.deadMarkers) {
          if (m.expectedInode !== null) continue;
          if (unlink === unlinkSync) clearLinklessMarker(m.path, m.identity);
          else {
            try { unlink(m.path); } catch {}
            releaseLockedFile(m.path);
          }
        }
      }
      if (existsSync(`${file.path}.wx`)) {
        try {
          unlink(`${file.path}.wx`);
        } catch {}
      }
      // meta.json 通常已随之删除；即便 unlink 因占用等失败，释放缓存条目也是
      // 安全方向——下次 tightenShadow 会重新收紧（fail-closed），不会绕过锁。
      releaseLockedFile(`${file.path}.meta.json`);
      releaseLockedFile(`${file.path}.wx`);
    } else if (!sharedOverlap && PENDING_BACKUP_NAME_RE.test(file.name) &&
               readPendingCutSidecar(file.path, alive, recoveredOwner) === "orphan") {
      try {
        if (unlink === unlinkSync) unlinkPendingSidecarLocked(file.path);
        else unlink(`${file.path}.pending`);
      } catch {}
    }
  }
  const fits = used + incomingBytes <= cap;
  const ok = !failed && (oversize || fits);
  if (ok) publishUsage();
  return {
    ok,
    deleted,
    freed,
    used,
    cap,
    oversize,
    failed,
  };
}
