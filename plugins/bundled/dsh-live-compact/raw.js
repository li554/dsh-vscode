/**
 * 工具原文。按 toolCallId 只写一次，写在官方修剪器换掉表面文本之前。
 * Raw tool text, written once per toolCallId, before the official pruner replaces the surface.
 *
 * 已有文件必须对得上首次 meta 的哈希。对不上就当没有完整备份，不用当前内容给自己重算信任。
 * An existing file must match the first meta hash. A mismatch is not a backup.
 */
import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, parse, resolve } from "node:path";
import {
  acquireExclusiveClaimChain,
  claimSharedSessionOwner,
  clearLinklessMarker,
  clearStrandedWxi,
  directoryIdentity,
  dirSupportsHardlinks,
  discardShadowFiles,
  ensureShadowDir,
  inspectLinklessMarkers,
  isLiveInProcessPendingBackup,
  isShadowRootOwned,
  lookupStrandedWxi,
  recordSessionRawPin,
  registerLivePendingBackup,
  releaseExclusiveClaim,
  shadowDescriptorIdentity,
  shadowFileIdentity,
  shadowRootForDir,
  tightenShadow,
  unregisterActiveLinklessWrite,
  unregisterLivePendingBackup,
  writeShadowFile,
  writeShadowOwner,
  withShadowRoot,
} from "./shadow.js";

export const PRUNE_MARKER = "[... tool result middle pruned ...]";

export function prunedTextContradictsOriginal(prunedText, originalText) {
  if (typeof prunedText !== "string" || typeof originalText !== "string") return false;
  const firstIdx = prunedText.indexOf(PRUNE_MARKER);
  if (firstIdx < 0) return false;
  const lastIdx = prunedText.lastIndexOf(PRUNE_MARKER);
  const head = prunedText.slice(0, firstIdx).replace(/\r?\n+$/, "");
  const tail = prunedText.slice(lastIdx + PRUNE_MARKER.length).replace(/^\r?\n+/, "");
  if (originalText.length === 0) return true;
  if (head.length + tail.length > originalText.length) return true;
  if (head && !originalText.startsWith(head)) return true;
  if (tail && !originalText.endsWith(tail)) return true;
  return false;
}

function pathDefinitelyAbsent(path) {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return error?.code === "ENOENT" || error?.code === "ENOTDIR";
  }
}

function transientCaptureError(error) {
  return ["ESHADOWBUSY", "EAGAIN", "EBUSY", "EINTR", "EIO"].includes(error?.code);
}

export function contentHash(text) {
  const hash = createHash("sha256");
  hash.update(typeof text === "string" ? Buffer.from(text, "utf8") : text);
  return hash.digest("hex");
}

export function rawName(toolCallId) {
  return `raw-${createHash("sha256").update(String(toolCallId)).digest("hex").slice(0, 16)}.txt`;
}

function readExisting(file, toolCallId, options = {}) {
  return readExistingSafe(file, toolCallId, options);
}

function readExistingSafe(file, toolCallId, { includeText = false } = {}) {
  const metaPath = `${file}.meta.json`;
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0);
  let rawFd = null;
  let metaFd = null;
  try {
    // Open raw and meta once each with O_NOFOLLOW|O_NONBLOCK (no lstat-to-open
    // reopen race, never follows symlinks, never blocks on POSIX FIFOs).
    // Treat nlink > 1n as RETRYABLE because normal hardlink publication
    // momentarily has 2 links between linkSync(tmp, file) and unlink(tmp).
    let preRaw = null;
    try {
      if (process.platform === "win32") {
        preRaw = lstatSync(file, { bigint: true });
        if (!preRaw.isFile()) return { ok: false, reason: "unreadable-file", toolCallId, retryable: false };
      }
      rawFd = openSync(file, openFlags);
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
        return { ok: false, reason: "missing-file", toolCallId };
      }
      if (error?.code === "ELOOP") {
        return { ok: false, reason: "unreadable-file", toolCallId, retryable: false };
      }
      return { ok: false, reason: "unreadable-file", toolCallId, retryable: transientCaptureError(error) };
    }
    const rawSt = fstatSync(rawFd, { bigint: true });
    if (!rawSt.isFile()) {
      return { ok: false, reason: "unreadable-file", toolCallId, retryable: false };
    }
    if (rawSt.nlink > 1n || (preRaw && (rawSt.dev !== preRaw.dev || rawSt.ino !== preRaw.ino))) {
      return { ok: false, reason: "unreadable-file", toolCallId, retryable: true };
    }
    let preMeta = null;
    try {
      if (process.platform === "win32") {
        preMeta = lstatSync(metaPath, { bigint: true });
        if (!preMeta.isFile()) return { ok: false, reason: "unreadable-meta", toolCallId, retryable: false };
      }
      metaFd = openSync(metaPath, openFlags);
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
        return { ok: false, reason: "missing-meta", toolCallId };
      }
      if (error?.code === "ELOOP") {
        return { ok: false, reason: "unreadable-meta", toolCallId, retryable: false };
      }
      return { ok: false, reason: "unreadable-meta", toolCallId, retryable: transientCaptureError(error) };
    }
    const metaSt = fstatSync(metaFd, { bigint: true });
    if (!metaSt.isFile()) {
      return { ok: false, reason: "unreadable-meta", toolCallId, retryable: false };
    }
    if (metaSt.nlink > 1n || (preMeta && (metaSt.dev !== preMeta.dev || metaSt.ino !== preMeta.ino))) {
      return { ok: false, reason: "unreadable-meta", toolCallId, retryable: true };
    }
    let rawMeta;
    try {
      rawMeta = readFileSync(metaFd, "utf8");
    } catch (error) {
      return { ok: false, reason: "unreadable-meta", toolCallId, retryable: transientCaptureError(error) };
    }
    let meta;
    try {
      meta = JSON.parse(rawMeta);
    } catch {
      return { ok: false, reason: "bad-meta", toolCallId };
    }
    if (meta?.toolCallId !== toolCallId || typeof meta.sha256 !== "string" || !Number.isInteger(meta.bytes)) {
      return { ok: false, reason: "bad-meta", toolCallId };
    }
    let stored;
    try {
      stored = readFileSync(rawFd);
    } catch (error) {
      return { ok: false, reason: "unreadable-file", toolCallId, retryable: transientCaptureError(error) };
    }
    if (stored.length !== meta.bytes || contentHash(stored) !== meta.sha256 || stored.includes(PRUNE_MARKER)) {
      return { ok: false, reason: "hash-mismatch", toolCallId };
    }
    return {
      ok: true,
      existed: true,
      path: file,
      bytes: stored.length,
      sha256: meta.sha256,
      toolCallId,
      label: meta.label || "",
      ...(includeText ? { text: stored.toString("utf8") } : {}),
    };
  } finally {
    if (metaFd !== null) { try { closeSync(metaFd); } catch {} }
    if (rawFd !== null) { try { closeSync(rawFd); } catch {} }
  }
}

function splitPathNoCollapse(rawPath, baseCur = "") {
  let cleaned = String(rawPath || "");
  if (process.platform === "win32") {
    if (cleaned.startsWith("\\\\?\\UNC\\") || cleaned.startsWith("\\??\\UNC\\")) {
      cleaned = `\\\\${cleaned.slice(8)}`;
    } else if (cleaned.startsWith("\\\\?\\") || cleaned.startsWith("\\??\\")) {
      cleaned = cleaned.slice(4);
    }
    if (/^\\\\[^\\]+\\[^\\]+/.test(cleaned)) {
      const p = parse(cleaned);
      return { root: p.root, segs: cleaned.slice(p.root.length).split(/[\\/]+/).filter(Boolean) };
    }
    if (/^[A-Za-z]:[\\/]/.test(cleaned)) {
      return { root: `${cleaned.slice(0, 2)}\\`, segs: cleaned.slice(3).split(/[\\/]+/).filter(Boolean) };
    }
    if (/^[\\/]/.test(cleaned)) {
      // Drive-relative Windows path (\foo\bar): preserve baseCur's drive root.
      const baseRoot = baseCur ? parse(baseCur).root : parse(process.cwd()).root;
      return { root: baseRoot, segs: cleaned.slice(1).split(/[\\/]+/).filter(Boolean) };
    }
    if (/^[A-Za-z]:/.test(cleaned)) {
      const driveBase = resolve(cleaned.slice(0, 2));
      const p = parse(driveBase);
      const baseSegs = driveBase.slice(p.root.length).split(/[\\/]+/).filter(Boolean);
      const tailSegs = cleaned.slice(2).split(/[\\/]+/).filter(Boolean);
      return { root: p.root, segs: [...baseSegs, ...tailSegs] };
    }
    return { root: null, segs: cleaned.split(/[\\/]+/).filter(Boolean) };
  }
  if (cleaned.startsWith("/")) {
    return { root: "/", segs: cleaned.slice(1).split("/").filter(Boolean) };
  }
  return { root: null, segs: cleaned.split("/").filter(Boolean) };
}

function snapshotAncestorChain(dir, dirStat) {
  const MAX_SYMLINK_HOPS = 40;
  const rawDir = String(dir || "");
  const hasDotDot = rawDir.split(/[\\/]+/).includes("..");
  const resolvedDir = hasDotDot ? "" : resolve(rawDir);
  const physicalDir = realpathSync.native(rawDir);
  const physicalStat = statSync(physicalDir, { bigint: true });
  if (!physicalStat.isDirectory() || physicalStat.dev !== dirStat.dev || physicalStat.ino !== dirStat.ino) {
    throw Object.assign(new Error("spine: shadow directory physical identity mismatch"), { code: "ESHADOWACCESS", step: "dir" });
  }
  const strictPaths = new Set([physicalDir, dirname(physicalDir)]);
  if (resolvedDir) {
    strictPaths.add(resolvedDir);
    strictPaths.add(dirname(resolvedDir));
  }
  const byPath = new Map();
  const recordPath = (p, knownSt = null, knownLst = null) => {
    const existing = byPath.get(p);
    if (existing) {
      if (strictPaths.has(p)) existing.strict = true;
      return existing;
    }
    const lst = knownLst || lstatSync(p, { bigint: true });
    const st = knownSt || statSync(p, { bigint: true });
    if (!st.isDirectory()) {
      throw Object.assign(new Error("spine: shadow ancestor is not a directory"), { code: "ESHADOWACCESS", step: "dir" });
    }
    const isSymlink = lst.isSymbolicLink();
    const target = isSymlink ? readlinkSync(p) : null;
    const entry = {
      path: p,
      dev: st.dev,
      ino: st.ino,
      ctimeNs: st.ctimeNs,
      ldev: lst.dev,
      lino: lst.ino,
      lctimeNs: lst.ctimeNs,
      isSymlink,
      target,
      strict: strictPaths.has(p),
    };
    byPath.set(p, entry);
    return entry;
  };

  // Component-by-component kernel-style namei walk without lexical ".."
  // collapsing across unexpanded symlinks: captures EVERY component, EVERY
  // intermediate symlink (including relative multi-hop targets containing ".."),
  // EVERY intermediate symlink target's parent chain, and the final canonical
  // path. Zero errors are swallowed so incomplete verification fails closed.
  const startSplit = splitPathNoCollapse(rawDir, process.cwd());
  let cur;
  let remaining;
  if (startSplit.root) {
    cur = startSplit.root;
    remaining = [...startSplit.segs];
  } else {
    const cwdSplit = splitPathNoCollapse(process.cwd());
    cur = cwdSplit.root;
    remaining = [...cwdSplit.segs, ...startSplit.segs];
  }
  recordPath(cur);
  let hops = 0;
  while (remaining.length > 0) {
    const seg = remaining.shift();
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      cur = dirname(cur);
      recordPath(cur);
      continue;
    }
    const next = join(cur, seg);
    const entry = recordPath(next);
    if (entry.isSymlink) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) {
        throw Object.assign(new Error("spine: shadow directory symlink loop"), { code: "ESHADOWACCESS", step: "dir" });
      }
      const targetSplit = splitPathNoCollapse(entry.target, cur);
      remaining.unshift(...targetSplit.segs);
      if (targetSplit.root) {
        cur = targetSplit.root;
        recordPath(cur);
      }
    } else {
      cur = next;
    }
  }

  strictPaths.add(cur);
  strictPaths.add(dirname(cur));
  // Also ensure every ancestor of physicalDir (and lexical ancestors of
  // resolvedDir when dir contains no ".." segments) are recorded.
  const extraWalks = resolvedDir ? [resolvedDir, physicalDir] : [physicalDir];
  for (const start of extraWalks) {
    let p = start;
    while (true) {
      recordPath(p);
      const parent = dirname(p);
      if (parent === p) break;
      p = parent;
    }
  }
  const finalResolved = byPath.get(cur);
  if (!finalResolved || finalResolved.dev !== dirStat.dev || finalResolved.ino !== dirStat.ino) {
    throw Object.assign(new Error("spine: shadow directory resolution mismatch"), { code: "ESHADOWACCESS", step: "dir" });
  }
  finalResolved.strict = true;
  const finalParent = byPath.get(dirname(cur));
  if (finalParent) finalParent.strict = true;
  return [...byPath.values()];
}

// Restart recovery is read-only: never manufacture an original from the surface.
// Resolve only the requested ID, with the same permissions/meta checks as capture.
export function readRawToolResult({ dir, toolCallId, access = {}, tighten = true, expectedDirIdentity = "", includeText = false }) {
  const base = rawName(toolCallId);
  const file = join(dir, base);
  if (expectedDirIdentity) {
    if (process.platform === "linux") {
      let dirFd = null;
      try {
        const flags = fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY || 0) | (fsConstants.O_NOFOLLOW || 0);
        dirFd = openSync(dir, flags);
        const dirBefore = fstatSync(dirFd, { bigint: true });
        const beforeId = dirBefore.isDirectory() && dirBefore.ino > 0n ? `${dirBefore.dev}:${dirBefore.ino}` : "";
        if (!beforeId || beforeId !== expectedDirIdentity) {
          throw Object.assign(new Error("spine: shadow directory identity changed before recovery read"), { code: "ESHADOWACCESS", step: "dir" });
        }
        // On Linux, anchor single-open O_NOFOLLOW|O_NONBLOCK descriptor reads
        // directly to the verified directory fd via /proc/self/fd/<dirFd>
        // (kernel openat semantics — immune to dir AND ancestor substitution).
        const readBase = join(`/proc/self/fd/${dirFd}`, base);
        if (tighten) {
          ensureShadowDir(dir, access);
          tightenShadow(file, "file", access);
          if (!pathDefinitelyAbsent(`${file}.meta.json`)) {
            tightenShadow(`${file}.meta.json`, "file", {
              ...access,
              allowSharedFileDisplacement: !isShadowRootOwned(),
            });
          }
        }
        const result = readExistingSafe(readBase, toolCallId, { includeText });
        if (result.ok) return { ...result, path: file };
        return result;
      } catch (error) {
        if (error?.code === "ESHADOWACCESS") throw error;
        if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
          return { ok: false, reason: "missing-file", toolCallId, retryable: true };
        }
        throw Object.assign(new Error("spine: shadow directory verification failed during recovery read", { cause: error }), { code: "ESHADOWACCESS", step: "dir" });
      } finally {
        if (dirFd !== null) { try { closeSync(dirFd); } catch {} }
      }
    }
    // macOS/BSD & Windows: snapshot BOTH lexical and physical canonical
    // ancestor chains before opening raw & meta once via O_NOFOLLOW|O_NONBLOCK.
    // Any identity change on ANY ancestor, or ctimeNs change on dir or
    // shadowRoot, immediately throws ESHADOWACCESS. Any ctimeNs change on a
    // higher ancestor (e.g. tmpdir) discards the read completely and retries at
    // most once so an ancestor A->B->A substitution can never be trusted.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let dirFd = null;
      try {
        let dirBefore;
        if (process.platform !== "win32") {
          const flags = fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY || 0) | (fsConstants.O_NOFOLLOW || 0);
          dirFd = openSync(dir, flags);
          dirBefore = fstatSync(dirFd, { bigint: true });
        } else {
          dirBefore = statSync(dir, { bigint: true });
        }
        const beforeId = dirBefore.isDirectory() && dirBefore.ino > 0n ? `${dirBefore.dev}:${dirBefore.ino}` : "";
        if (!beforeId || beforeId !== expectedDirIdentity) {
          throw Object.assign(new Error("spine: shadow directory identity changed before recovery read"), { code: "ESHADOWACCESS", step: "dir" });
        }
        const ancestorsBefore = snapshotAncestorChain(dir, dirBefore);
        if (tighten) {
          ensureShadowDir(dir, access);
          tightenShadow(file, "file", access);
          if (!pathDefinitelyAbsent(`${file}.meta.json`)) {
            tightenShadow(`${file}.meta.json`, "file", {
              ...access,
              allowSharedFileDisplacement: !isShadowRootOwned(),
            });
          }
        }
        const result = readExistingSafe(file, toolCallId, { includeText });
        let higherAncestorTouched = false;
        const dirAfter = dirFd !== null ? fstatSync(dirFd, { bigint: true }) : statSync(dir, { bigint: true });
        let currentId = "";
        try { currentId = directoryIdentity(dir); } catch {}
        if (dirAfter.ctimeNs !== dirBefore.ctimeNs || currentId !== expectedDirIdentity) {
          throw Object.assign(new Error("spine: shadow directory changed during recovery read"), { code: "ESHADOWACCESS", step: "dir" });
        }
        for (let i = 0; i < ancestorsBefore.length; i += 1) {
          const prev = ancestorsBefore[i];
          const lnow = lstatSync(prev.path, { bigint: true });
          const now = statSync(prev.path, { bigint: true });
          if (!now.isDirectory() || now.dev !== prev.dev || now.ino !== prev.ino ||
              lnow.dev !== prev.ldev || lnow.ino !== prev.lino ||
              lnow.isSymbolicLink() !== prev.isSymlink) {
            throw Object.assign(new Error("spine: shadow ancestor identity changed during recovery read"), { code: "ESHADOWACCESS", step: "dir" });
          }
          if (prev.isSymlink) {
            if (lnow.ctimeNs !== prev.lctimeNs || readlinkSync(prev.path) !== prev.target) {
              throw Object.assign(new Error("spine: shadow ancestor symlink changed during recovery read"), { code: "ESHADOWACCESS", step: "dir" });
            }
          }
          if (now.ctimeNs !== prev.ctimeNs || (!prev.isSymlink && lnow.ctimeNs !== prev.lctimeNs)) {
            if (prev.strict) {
              throw Object.assign(new Error("spine: shadow root changed during recovery read"), { code: "ESHADOWACCESS", step: "dir" });
            }
            higherAncestorTouched = true;
          }
        }
        if (higherAncestorTouched) {
          if (attempt === 0) continue;
          throw Object.assign(new Error("spine: shadow ancestor changed during recovery read"), { code: "ESHADOWACCESS", step: "dir" });
        }
        return result;
      } catch (error) {
        if (error?.code === "ESHADOWACCESS") throw error;
        if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
          return { ok: false, reason: "missing-file", toolCallId, retryable: true };
        }
        throw Object.assign(new Error("spine: shadow directory verification failed during recovery read", { cause: error }), { code: "ESHADOWACCESS", step: "dir" });
      } finally {
        if (dirFd !== null) { try { closeSync(dirFd); } catch {} }
      }
    }
  }
  if (tighten) {
    let preInfo;
    try {
      preInfo = lstatSync(file, { bigint: true });
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
        return { ok: false, reason: "missing-file", toolCallId };
      }
      return {
        ok: false,
        reason: "unreadable-file",
        toolCallId,
        retryable: transientCaptureError(error),
      };
    }
    if (!preInfo.isFile()) {
      return { ok: false, reason: "unreadable-file", toolCallId, retryable: false };
    }
    ensureShadowDir(dir, access);
    tightenShadow(file, "file", access);
    if (!pathDefinitelyAbsent(`${file}.meta.json`)) {
      tightenShadow(`${file}.meta.json`, "file", {
        ...access,
        allowSharedFileDisplacement: !isShadowRootOwned(),
      });
    }
  }
  return readExistingSafe(file, toolCallId, { includeText });
}

export function verifyRawText(record, text) {
  const id = record?.toolCallId || "";
  if (!record?.ok || !record.path || !record.sha256 || !id || typeof text !== "string") {
    return { ok: false, toolCallId: id };
  }
  const preBytes = Buffer.from(text, "utf8");
  if (contentHash(preBytes) === record.sha256 && preBytes.length === record.bytes && !text.includes(PRUNE_MARKER)) {
    return {
      ok: true,
      text,
      toolCallId: id,
      path: record.path,
      sha256: record.sha256,
      bytes: preBytes.length,
      label: record.label || "",
    };
  }
  return { ok: false, toolCallId: id };
}

export function verifiedRaw(record, readFile = readFileSync) {
  const id = record?.toolCallId || "";
  if (!record?.ok || !record.path || !record.sha256 || !id) return { ok: false, toolCallId: id };
  let stored;
  if (readFile === readFileSync) {
    const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0);
    let fd = null;
    try {
      let pre = null;
      if (process.platform === "win32") {
        pre = lstatSync(record.path, { bigint: true });
        if (!pre.isFile()) return { ok: false, toolCallId: id };
      }
      fd = openSync(record.path, openFlags);
      const st = fstatSync(fd, { bigint: true });
      if (!st.isFile() || (pre && (st.dev !== pre.dev || st.ino !== pre.ino))) {
        return { ok: false, toolCallId: id };
      }
      stored = readFileSync(fd);
    } catch (error) {
      const retryable = transientCaptureError(error);
      return { ok: false, toolCallId: id, ...(retryable ? { reason: "unreadable-file", retryable: true } : {}) };
    } finally {
      if (fd !== null) { try { closeSync(fd); } catch {} }
    }
  } else {
    try {
      stored = readFile(record.path);
    } catch (error) {
      const retryable = transientCaptureError(error);
      return { ok: false, toolCallId: id, ...(retryable ? { reason: "unreadable-file", retryable: true } : {}) };
    }
  }
  const bytes = typeof stored === "string" ? Buffer.from(stored, "utf8") : stored;
  const text = typeof stored === "string" ? stored : stored.toString("utf8");
  if (contentHash(bytes) !== record.sha256 || bytes.length !== record.bytes || text.includes(PRUNE_MARKER)) {
    return { ok: false, toolCallId: id };
  }
  return {
    ok: true,
    text,
    toolCallId: id,
    path: record.path,
    sha256: record.sha256,
    bytes: bytes.length,
    label: record.label || "",
  };
}

export function rawExcerptText(surface, record) {
  const checked = record?.ok ? verifiedRaw(record) : null;
  if (checked?.ok) return { text: checked.text, raw: checked };
  const surfaceText = String(surface ?? "");
  const id = record?.toolCallId || "";
  if (record && surfaceText.includes(PRUNE_MARKER)) return { text: "", raw: id ? { ok: false, toolCallId: id } : undefined };
  if (record) return { text: surfaceText, raw: { ok: false, toolCallId: id } };
  return { text: surfaceText, raw: undefined };
}

// 同一个 toolCallId 只写一次。文件已在就核验 meta，不覆盖。
// 正文已经带修剪标记、又没有旧文件时，不把修剪后的文本当成原文。
// Write once per toolCallId. An existing file is verified, never overwritten.
// Pruned text with no earlier file is not stored as the original.
export function captureToolResult(options) {
  const { dir, toolCallId, access = {}, root = shadowRootForDir(dir) } = options;
  if (!toolCallId) return { ok: false, reason: "missing-id", toolCallId: "" };
  if (!existsSync(join(dir, rawName(toolCallId))) && String(options.text ?? "").includes(PRUNE_MARKER)) {
    return { ok: false, reason: "already-pruned", toolCallId, unrecoverable: true };
  }
  try {
    ensureShadowDir(dir, access);
  } catch (error) {
    if (error?.code === "ESHADOWACCESS" || error?.code === "ESHADOWCLEANUP") throw error;
    return { ok: false, reason: "unwritable", toolCallId, retryable: transientCaptureError(error) };
  }
  let entered = false;
  try {
    return withShadowRoot(root, () => {
      entered = true;
      return captureToolResultLocked({ ...options, root });
    });
  } catch (error) {
    if (!entered || transientCaptureError(error)) return { ok: false, reason: "unwritable", toolCallId, retryable: transientCaptureError(error) };
    throw error; // In particular, preserve exceptions from failed raw cleanup.
  }
}

function captureToolResultLocked({
  dir,
  toolCallId,
  text,
  turn,
  name,
  pathLabel,
  access = {},
  root = shadowRootForDir(dir),
  allowPruned,
}) {
  if (!toolCallId) {
    return { ok: false, reason: "missing-id", toolCallId: "" };
  }

  const body = String(text ?? "");
  const file = join(dir, rawName(toolCallId));
  const metaPath = `${file}.meta.json`;
  const bytes = Buffer.from(body, "utf8");
  const hash = contentHash(bytes);

  if (!existsSync(file) && body.includes(PRUNE_MARKER)) {
    return { ok: false, reason: "already-pruned", toolCallId, unrecoverable: true };
  }

  const readProtectedExisting = () => readRawToolResult({ dir, toolCallId, access });

  let createdRaw = false;
  let createdRawIdentity = "";
  let createdRawLinkless = false;
  let createdRawWxPath = "";
  let createdRawWxIdentity = "";
  let createdRawWxiPath = "";
  let createdRawWxiIdentity = "";
  let createdRawWriteToken = "";
  let createdMeta = false;
  let pendingRegistered = false;
  let recoveryClaim = null;

  const verifyExistingAgainstBody = (existing) => {
    if (body.includes(PRUNE_MARKER)) {
      const rawProv = typeof allowPruned === "function" ? allowPruned(existing) : "unknown";
      const prov = rawProv === true ? "matched" : rawProv === false ? "unknown" : rawProv;
      if (prov === "contradicted") {
        return { ok: false, reason: "duplicate-tool-call-id", toolCallId, retryable: false };
      }
      if (prov !== "matched") {
        const checked = verifiedRaw(existing);
        if (!checked.ok) {
          return { ok: false, reason: checked.reason || "hash-mismatch", toolCallId, retryable: checked.retryable === true };
        }
        if (prunedTextContradictsOriginal(body, checked.text)) {
          return { ok: false, reason: "duplicate-tool-call-id", toolCallId, retryable: false };
        }
      }
      return null;
    }
    if (existing.sha256 !== hash || existing.bytes !== bytes.length) {
      return { ok: false, reason: "duplicate-tool-call-id", toolCallId, retryable: false };
    }
    return null;
  };

  try {
    if (existsSync(file)) {
      // Under EITHER owned or shared root guard, if metadata is not yet on disk:
      // Follow S1 (lstat regular 1-link) -> S2 (inspect .wx-* markers; abort if
      // live) -> S3 (open O_RDONLY|O_NOFOLLOW|O_NONBLOCK, fstat verify preId,
      // read final bytes) -> S4 (recheck preId & absent metaPath). Because S2
      // proves any linkless writer is ALREADY dead BEFORE S3 reads, same-inode
      // reads can never be stale. Neither owned nor shared paths may discard or
      // overwrite contradicting raw bytes; dead-marker recovery serializes BOTH
      // exact adoption and strict-prefix replacement on a fixed per-file claim
      // key released in finally.
      if (pathDefinitelyAbsent(metaPath)) {
        const owned = isShadowRootOwned();
        if (!body.includes(PRUNE_MARKER) && !isLiveInProcessPendingBackup(file)) {
          let preId = "";
          try {
            const pre = lstatSync(file, { bigint: true });
            if (pre.isFile() && pre.nlink === 1n) preId = shadowFileIdentity(file);
          } catch {}
          if (preId) {
            const markers = inspectLinklessMarkers(dir, file);
            if (markers.state !== "live" && shadowFileIdentity(file) === preId && pathDefinitelyAbsent(metaPath)) {
              const readRawInode = (expectedId) => {
                let openedFd = null;
                try {
                  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0);
                  openedFd = openSync(file, flags);
                  const st = fstatSync(openedFd, { bigint: true });
                  if (!st.isFile() || st.nlink !== 1n) return null;
                  if (shadowDescriptorIdentity(openedFd) !== expectedId) return null;
                  return readFileSync(openedFd);
                } catch {
                  return null;
                } finally {
                  if (openedFd !== null) { try { closeSync(openedFd); } catch {} }
                }
              };
              const stored = readRawInode(preId);
              if (stored !== null && shadowFileIdentity(file) === preId && pathDefinitelyAbsent(metaPath)) {
                const exactBytes = stored.length === bytes.length && contentHash(stored) === hash;
                const strictPrefix = stored.length < bytes.length && bytes.subarray(0, stored.length).equals(stored);
                const clearDeadMarkers = (list) => {
                  for (const m of list) clearLinklessMarker(m.path, m.identity);
                };
                if (markers.state === "none") {
                  // An unmarked pre-metadata raw came from an atomic hardlink
                  // publication that flushed the complete body before linking.
                  // NEVER extend or overwrite it via strictPrefix (even under
                  // an owned guard — only exact byte adoption preserves it).
                  if (!exactBytes) {
                    if (owned || (dirSupportsHardlinks(dir) &&
                        inspectLinklessMarkers(dir, file).state === "none" &&
                        shadowFileIdentity(file) === preId && pathDefinitelyAbsent(metaPath))) {
                      return { ok: false, reason: "duplicate-tool-call-id", toolCallId, retryable: false };
                    }
                  }
                  const canAdoptExact = owned
                    ? exactBytes
                    : (exactBytes && dirSupportsHardlinks(dir));
                  if (canAdoptExact &&
                      inspectLinklessMarkers(dir, file).state === "none" &&
                      shadowFileIdentity(file) === preId && pathDefinitelyAbsent(metaPath)) {
                    pendingRegistered = registerLivePendingBackup(file);
                    if (!pendingRegistered) {
                      throw Object.assign(new Error("shadow live-pending registration table is saturated"), { code: "ESHADOWBUSY" });
                    }
                    tightenShadow(file, "file", access);
                    if (shadowFileIdentity(file) !== preId || !pathDefinitelyAbsent(metaPath)) {
                      if (pathDefinitelyAbsent(metaPath)) {
                        return { ok: false, reason: "missing-meta", toolCallId, retryable: true };
                      }
                    } else {
                      writeShadowFile(
                        metaPath,
                        JSON.stringify({
                          toolCallId,
                          bytes: bytes.length,
                          sha256: hash,
                          turn: turn ?? null,
                          name: name || "",
                          label: pathLabel || "",
                        }),
                        access,
                        { root },
                      );
                      createdMeta = true;
                      const verified = readExisting(file, toolCallId);
                      if (!verified.ok) {
                        if (verified.reason === "missing-file" || verified.reason === "missing-meta") {
                          return { ...verified, retryable: true };
                        }
                        return verified;
                      }
                      if (verified.sha256 !== hash || verified.bytes !== bytes.length) {
                        return { ok: false, reason: "duplicate-tool-call-id", toolCallId, retryable: false };
                      }
                      recordSessionRawPin(dir, basename(file), root);
                      return {
                        ok: true,
                        existed: false,
                        path: file,
                        bytes: bytes.length,
                        sha256: hash,
                        toolCallId,
                        label: pathLabel || "",
                      };
                    }
                  }
                } else if (markers.state === "dead") {
                  // A dead pre-open .wx-* marker NEVER proves which writer
                  // created the destination inode at file (another hardlink
                  // writer may have published a shorter complete original).
                  // Only permit strictPrefix replacement when at least one dead
                  // post-open .wxi-* marker binds THIS exact inode (preId) AND
                  // EVERY .wxi-* marker for preId certifies this replay's exact
                  // (bytes.length, hash). Any contradicting .wxi-* for preId or
                  // uncertified non-exact body is refused as duplicate-tool-call-id.
                  const stranded = lookupStrandedWxi(file, preId, markers.deadMarkers);
                  const inodeMarkers = [
                    ...markers.deadMarkers.filter((m) => m.expectedInode === preId),
                    ...stranded.entries,
                  ];
                  const anyInodeContradicts = inodeMarkers.some(
                    (m) => m.expectedBytes !== bytes.length || m.expectedSha256 !== hash,
                  );
                  const certifiedByInode = inodeMarkers.length > 0 && inodeMarkers.every(
                    (m) => m.expectedBytes === bytes.length && m.expectedSha256 === hash,
                  );
                  if (anyInodeContradicts) {
                    return { ok: false, reason: "duplicate-tool-call-id", toolCallId, retryable: false };
                  }
                  if (!exactBytes && !(strictPrefix && certifiedByInode)) {
                    if (strictPrefix && stranded.overflowed) {
                      return { ok: false, reason: "missing-meta", toolCallId, retryable: true };
                    }
                    return { ok: false, reason: "duplicate-tool-call-id", toolCallId, retryable: false };
                  }
                  // Serialize ALL dead-marker recoveries (exact adoption AND
                  // inode-certified strict-prefix replacement, under owned or
                  // shared guard) on a fixed filename-scoped releasable claim
                  // key released in finally.
                  recoveryClaim = acquireExclusiveClaimChain(dir, `raw-${basename(file)}`, access, root, { releasable: true });
                  if (recoveryClaim.won && pathDefinitelyAbsent(metaPath)) {
                    const postMarkers = inspectLinklessMarkers(dir, file);
                    if (postMarkers.state === "dead" && shadowFileIdentity(file) === preId) {
                      const postStranded = lookupStrandedWxi(file, preId, postMarkers.deadMarkers);
                      const postInodeMarkers = [
                        ...postMarkers.deadMarkers.filter((m) => m.expectedInode === preId),
                        ...postStranded.entries,
                      ];
                      const postAnyContradicts = postInodeMarkers.some(
                        (m) => m.expectedBytes !== bytes.length || m.expectedSha256 !== hash,
                      );
                      const postCertifiedByInode = postInodeMarkers.length > 0 && postInodeMarkers.every(
                        (m) => m.expectedBytes === bytes.length && m.expectedSha256 === hash,
                      );
                      const recheck = readRawInode(preId);
                      if (recheck !== null) {
                        const reExact = recheck.length === bytes.length && contentHash(recheck) === hash;
                        const rePrefix = recheck.length < bytes.length && bytes.subarray(0, recheck.length).equals(recheck);
                        if (postAnyContradicts) {
                          return { ok: false, reason: "duplicate-tool-call-id", toolCallId, retryable: false };
                        }
                        if (!reExact && !(rePrefix && postCertifiedByInode)) {
                          if (rePrefix && postStranded.overflowed) {
                            return { ok: false, reason: "missing-meta", toolCallId, retryable: true };
                          }
                          return { ok: false, reason: "duplicate-tool-call-id", toolCallId, retryable: false };
                        }
                        pendingRegistered = registerLivePendingBackup(file);
                        if (!pendingRegistered) {
                          throw Object.assign(new Error("shadow live-pending registration table is saturated"), { code: "ESHADOWBUSY" });
                        }
                        if (rePrefix) {
                          writeShadowFile(file, bytes, access, { exclusive: false, root });
                        } else {
                          tightenShadow(file, "file", access);
                          if (shadowFileIdentity(file) !== preId || !pathDefinitelyAbsent(metaPath)) {
                            if (pathDefinitelyAbsent(metaPath)) {
                              return { ok: false, reason: "missing-meta", toolCallId, retryable: true };
                            }
                          }
                        }
                        if (rePrefix || pathDefinitelyAbsent(metaPath)) {
                          writeShadowFile(
                            metaPath,
                            JSON.stringify({
                              toolCallId,
                              bytes: bytes.length,
                              sha256: hash,
                              turn: turn ?? null,
                              name: name || "",
                              label: pathLabel || "",
                            }),
                            access,
                            { root },
                          );
                          createdMeta = true;
                          clearDeadMarkers(postMarkers.deadMarkers);
                          clearStrandedWxi(postMarkers.deadMarkers);
                          const verified = readExisting(file, toolCallId);
                          if (!verified.ok) {
                            if (verified.reason === "missing-file" || verified.reason === "missing-meta") {
                              return { ...verified, retryable: true };
                            }
                            return verified;
                          }
                          if (verified.sha256 !== hash || verified.bytes !== bytes.length) {
                            return { ok: false, reason: "duplicate-tool-call-id", toolCallId, retryable: false };
                          }
                          recordSessionRawPin(dir, basename(file), root);
                          return {
                            ok: true,
                            existed: false,
                            path: file,
                            bytes: bytes.length,
                            sha256: hash,
                            toolCallId,
                            label: pathLabel || "",
                          };
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
        if (pathDefinitelyAbsent(metaPath)) {
          return { ok: false, reason: "missing-meta", toolCallId, retryable: true };
        }
      }
      const existing = readProtectedExisting();
      if (!existing.ok) {
        if (existing.reason === "missing-meta") {
          return { ...existing, retryable: true };
        }
        return existing;
      }
      const mismatch = verifyExistingAgainstBody(existing);
      if (mismatch) return mismatch;
      recordSessionRawPin(dir, basename(file), root);
      return existing;
    }

    if (body.includes(PRUNE_MARKER)) {
      return { ok: false, reason: "already-pruned", toolCallId, unrecoverable: true };
    }

    let metaSurvives = false;
    try {
      lstatSync(metaPath);
      metaSurvives = true;
    } catch (metaErr) {
      if (metaErr?.code !== "ENOENT" && metaErr?.code !== "ENOTDIR") {
        return { ok: false, reason: "unreadable-meta", toolCallId, retryable: transientCaptureError(metaErr) };
      }
    }
    if (metaSurvives) {
      // Recheck raw before declaring permanent missing-file: under a shared
      // guard a concurrent peer may have published BOTH raw and meta between
      // existsSync(file) above and lstatSync(metaPath).
      if (!pathDefinitelyAbsent(file)) {
        const existing = readProtectedExisting();
        if (!existing.ok) {
          if (existing.reason === "missing-meta" || existing.reason === "missing-file") {
            return { ...existing, retryable: true };
          }
          return existing;
        }
        const mismatch = verifyExistingAgainstBody(existing);
        if (mismatch) return mismatch;
        recordSessionRawPin(dir, basename(file), root);
        return existing;
      }
      // Confirm metaPath still survives while file remains definitely absent.
      let metaStillExists = false;
      try {
        lstatSync(metaPath);
        metaStillExists = true;
      } catch (reErr) {
        if (reErr?.code !== "ENOENT" && reErr?.code !== "ENOTDIR") {
          return { ok: false, reason: "unreadable-meta", toolCallId, retryable: transientCaptureError(reErr) };
        }
      }
      if (!metaStillExists) {
        return { ok: false, reason: "missing-meta", toolCallId, retryable: true };
      }
      if (!pathDefinitelyAbsent(file)) {
        return { ok: false, reason: "missing-file", toolCallId, retryable: true };
      }
      // Surviving first-write metadata without its raw body indicates
      // post-capture raw deletion damage. Never write a replay body or
      // overwrite the surviving metadata.
      return { ok: false, reason: "missing-file", toolCallId, retryable: false };
    }

    pendingRegistered = registerLivePendingBackup(file);
    if (!pendingRegistered) {
      throw Object.assign(new Error("shadow live-pending registration table is saturated"), { code: "ESHADOWBUSY" });
    }
    writeShadowFile(file, bytes, access, {
      exclusive: true,
      trackLinklessMarker: true,
      keepLinklessMarker: true,
      linklessDigest: { bytes: bytes.length, sha256: hash },
      root,
      // Under a shared guard, never unlink a hardlink-published raw (peers on
      // hardlink-capable directories may concurrently adopt & pin it via
      // exactExistingRaw). Only owned guards, or THIS call's linkless
      // open("wx") publication (guarded by its live .wx-<pid>-<token> marker),
      // may roll back a pre-metadata raw.
      canRollbackPostPublish: ({ linkless } = {}) =>
        (isShadowRootOwned() || linkless === true) &&
        pathDefinitelyAbsent(metaPath),
      onPublishedIdentity: (identity, info) => {
        createdRawIdentity = identity;
        if (info?.linkless) createdRawLinkless = true;
        if (info?.wxMarkerPath) createdRawWxPath = info.wxMarkerPath;
        if (info?.wxMarkerIdentity) createdRawWxIdentity = info.wxMarkerIdentity;
        if (info?.wxiMarkerPath) createdRawWxiPath = info.wxiMarkerPath;
        if (info?.wxiMarkerIdentity) createdRawWxiIdentity = info.wxiMarkerIdentity;
      },
      onLinklessWriteToken: (token) => {
        createdRawWriteToken = token;
      },
    });
    createdRaw = true;

    writeShadowFile(
      metaPath,
      JSON.stringify({
        toolCallId,
        bytes: bytes.length,
        sha256: hash,
        turn: turn ?? null,
        name: name || "",
        label: pathLabel || "",
      }),
      access,
      { root },
    );
    createdMeta = true;
    if (createdRawLinkless && createdRawWxiPath) clearLinklessMarker(createdRawWxiPath, createdRawWxiIdentity);
    if (createdRawLinkless && createdRawWxPath) clearLinklessMarker(createdRawWxPath, createdRawWxIdentity);
    recordSessionRawPin(dir, basename(file), root);

    return {
      ok: true,
      existed: false,
      path: file,
      bytes: bytes.length,
      sha256: hash,
      toolCallId,
      label: pathLabel || "",
    };
  } catch (error) {
    // Only discard an incomplete raw when owned (or when THIS call published
    // via linkless open("wx"), which peers never adopt pre-metadata), after
    // confirming metadata is absent and file still refers to our exact inode.
    // Remove inode-bound .wxi FIRST so the inode is never freed while .wxi
    // still references it.
    const canDiscardIncompleteRaw = isShadowRootOwned() || createdRawLinkless === true;
    if (createdRaw && !createdMeta && canDiscardIncompleteRaw && pathDefinitelyAbsent(metaPath) &&
        createdRawIdentity && shadowFileIdentity(file) === createdRawIdentity) {
      let wxiCleared = true;
      if (createdRawLinkless && createdRawWxiPath) {
        clearLinklessMarker(createdRawWxiPath, createdRawWxiIdentity);
        wxiCleared = pathDefinitelyAbsent(createdRawWxiPath);
      }
      if (wxiCleared) {
        discardShadowFiles([file], error);
      }
      if (createdRawLinkless && createdRawWxPath && pathDefinitelyAbsent(file)) {
        clearLinklessMarker(createdRawWxPath, createdRawWxIdentity);
      }
    }

    // Under a shared guard, two concurrent same-body writers may both rename
    // identical metaPath files, causing the displaced writer's post-rename
    // descriptor identity check to raise ESHADOWACCESS ("identity changed").
    // Re-verify the published pair (including full ACL/mode tightening) so
    // benign concurrent metadata renames succeed instead of poisoning rawSeen.
    if (error?.code === "ESHADOWACCESS" && !isShadowRootOwned() && !pathDefinitelyAbsent(metaPath) &&
        String(error?.cause?.message || "").includes("identity changed")) {
      let existing;
      try {
        existing = readProtectedExisting();
      } catch (rereadError) {
        if (rereadError?.code === "ESHADOWACCESS" && rereadError?.cause?.__shadowSharedFileDisplaced === true) {
          return { ok: false, reason: "unreadable-meta", toolCallId, retryable: true };
        }
        throw rereadError;
      }
      if (existing.ok) {
        const mismatch = verifyExistingAgainstBody(existing);
        if (mismatch) return mismatch;
        if (createdRawLinkless && createdRawWxiPath) clearLinklessMarker(createdRawWxiPath, createdRawWxiIdentity);
        if (createdRawLinkless && createdRawWxPath) clearLinklessMarker(createdRawWxPath, createdRawWxIdentity);
        recordSessionRawPin(dir, basename(file), root);
        return existing;
      }
      if (existing.retryable === true || existing.reason === "missing-meta" || existing.reason === "missing-file") {
        return { ...existing, retryable: true };
      }
    }

    if (
      error?.code === "ESHADOWACCESS" ||
      error?.code === "ESHADOWCLEANUP"
    ) {
      throw error;
    }

    if (error?.code === "EEXIST") {
      if (pathDefinitelyAbsent(file)) {
        return { ok: false, reason: "missing-file", toolCallId, retryable: true };
      }
      if (!isShadowRootOwned() && pathDefinitelyAbsent(metaPath)) {
        return { ok: false, reason: "missing-meta", toolCallId, retryable: true };
      }
      const existing = readProtectedExisting();
      if (existing.ok) {
        const mismatch = verifyExistingAgainstBody(existing);
        if (mismatch) return mismatch;
        recordSessionRawPin(dir, basename(file), root);
        return existing;
      }
      if (existing.reason === "missing-meta" || existing.reason === "missing-file") {
        return { ...existing, retryable: true };
      }
      return existing;
    }

    return { ok: false, reason: "unwritable", toolCallId, retryable: transientCaptureError(error) };
  } finally {
    if (createdRawWriteToken) unregisterActiveLinklessWrite(createdRawWriteToken);
    if (pendingRegistered) unregisterLivePendingBackup(file);
    if (recoveryClaim?.won) releaseExclusiveClaim(recoveryClaim);
  }
}

export function captureOwnedToolResult(options) {
  const { dir, access = {}, root = shadowRootForDir(dir) } = options;
  ensureShadowDir(dir, access);
  return withShadowRoot(root, () => captureOwnedToolResultLocked({ ...options, root }));
}

function captureOwnedToolResultLocked(options) {
  const { dir, access = {}, root } = options;
  const owner = join(dir, "owner");
  if (!isShadowRootOwned()) {
    // Under a non-exclusive shared guard, run captureToolResult BEFORE touching
    // owner so a contending EEXIST loser never overwrites the winner's session
    // PID, and serialize dead-owner takeover via an exclusive per-inode claim.
    const result = captureToolResult({ ...options, root });
    if (result?.ok) {
      claimSharedSessionOwner(dir, access, root);
    }
    return result;
  }
  const ownerExisted = existsSync(owner);
  let ownerWritten = false;
  let ownerIdentity = "";

  try {
    writeShadowOwner(dir, access, root);
    ownerWritten = true;
    ownerIdentity = shadowFileIdentity(owner);
    return captureToolResult({ ...options, root });
  } catch (error) {
    if (ownerWritten && !ownerExisted && isShadowRootOwned() && error?.code !== "EEXIST" &&
        ownerIdentity && shadowFileIdentity(owner) === ownerIdentity) {
      discardShadowFiles([owner], error);
    }
    throw error;
  }
}

export function pointerFor(record, readFile = readFileSync) {
  const id = record?.toolCallId || "";
  if (!id) return "";
  const checked = record?.ok ? verifiedRaw(record, readFile) : null;
  if (!checked?.ok) return `无完整备份 [${id}]`;
  const label = checked.label ? `${checked.label} ` : "";
  return `${label}原文 ${checked.path} sha256:${checked.sha256.slice(0, 12)} ${checked.bytes}字节 [${id}]`;
}

export function restoreToolText(message, record) {
  const id = message?.toolCallId || message?.message?.toolCallId || "";
  if (!id) return message;
  const checked = verifiedRaw(record?.toolCallId ? record : { ...record, toolCallId: id });
  if (!checked.ok) return message;
  return {
    ...message,
    role: message?.role || message?.message?.role || "tool",
    content: checked.text,
    toolCallId: id,
  };
}

export function verifiedIds(records) {
  const ids = new Set();
  for (const record of records || []) {
    if (record?.toolCallId && verifiedRaw(record).ok) ids.add(record.toolCallId);
  }
  return ids;
}

export function runPruneAfterCapture(ids, captured, prune) {
  for (const id of ids || []) {
    if (!captured?.has?.(id)) throw new Error(`spine: raw backup missing before prune: ${id}`);
  }
  return prune();
}
