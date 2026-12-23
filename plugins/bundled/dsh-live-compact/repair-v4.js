// Narrow recovery for the 1.1.23 prune-in-compaction bug (#104).
import fs from "node:fs";
import { dirname, join, resolve, basename } from "node:path";
import { randomUUID } from "node:crypto";
import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { isDeepStrictEqual } from "node:util";
import { acquireWindowsSessionLease, loadSessionLock, loadV4Catalog } from "./adapter.js";
import { tightenCreatedShadow } from "./shadow.js";

const filename = "session.v4.jsonl.zstd";
// Node 22 one-shot decompression stops at the first frame. DSH stores the
// header and every append as independent frames. Walk the RFC 8878 block
// boundaries, never search compressed payload bytes for a magic number.
function frames(bytes) {
  const parts = [];
  let i = 0;
  while (i < bytes.length) {
    const start = i;
    if (bytes.readUInt32LE(i) !== 0xfd2fb528) throw Error("Invalid Zstandard magic");
    const flags = bytes.readUInt8(i + 4);
    if (flags & 0x18) throw Error("Invalid Zstandard frame descriptor");
    const single = !!(flags & 32);
    i += 5 + Number(!single) + [0, 1, 2, 4][flags & 3] + [Number(single), 2, 4, 8][flags >> 6];
    for (;;) {
      const block = bytes.readUIntLE(i, 3);
      const type = (block >> 1) & 3;
      if (type === 3) throw Error("Reserved Zstandard block");
      i += 3 + (type === 1 ? 1 : block >>> 3);
      if (block & 1) break;
    }
    if (flags & 4) i += 4;
    if (i > bytes.length) throw Error("Truncated Zstandard frame");
    parts.push(zstdDecompressSync(bytes.subarray(start, i)));
  }
  return Buffer.concat(parts);
}

function decode(bytes) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(frames(bytes));
  if (!text.endsWith("\n")) throw Error("Incomplete JSONL record");
  const lines = text.slice(0, -1).split("\n");
  const rows = lines.map((line) => JSON.parse(line));
  if (rows[0]?.type !== "session" || rows[0].version !== 4) throw Error("Expected a V4 header");
  return { lines, rows };
}

export async function validateV4(bytes) {
  const { sessionFormatCatalog } = await loadV4Catalog();
  const { rows } = decode(bytes);
  const restore = sessionFormatCatalog.createRestore(rows[0], { recovery: "strict", validation: "current" });
  for (const row of rows.slice(1)) restore.decodeRow(row);
  const artifact = restore.finish();
  if (artifact.events.length !== rows.length - 1) throw Error("V4 restore dropped events");
  return artifact;
}

function replacement(a, p, m, z) {
  if (
    a.type !== "compaction/start" ||
    p.type !== "compaction/prune" ||
    m.type !== "user/message" ||
    z.type !== "compaction/end"
  )
    return;
  const { compactionId, turn } = a.data;
  const { shadowedSeqs, shadowedRange, shadowedTokenCount } = p.data;
  const { source, content } = m.data;
  if (
    !compactionId ||
    !isDeepStrictEqual(a.data, { compactionId, turn }) ||
    !isDeepStrictEqual(a.data, z.data) ||
    !Object.hasOwn(a.data, "turn") ||
    z.data.turn !== turn ||
    z.data.compactionId !== compactionId ||
    Object.hasOwn(z.data, "error") ||
    p.seq !== a.seq + 1 ||
    m.seq !== p.seq + 1 ||
    z.seq !== m.seq + 1 ||
    source?.kind !== "spine-checkpoint" ||
    source.compactionId !== compactionId ||
    m.data.role !== "user" ||
    !Array.isArray(content) ||
    content.length < 2 ||
    !content[0]?.text?.endsWith("\n\nSpine extract.") ||
    !content.slice(1).every((b) => b.type === "text" && typeof b.text === "string") ||
    !shadowedSeqs?.length ||
    shadowedRange?.start !== shadowedSeqs[0] ||
    shadowedRange.end !== shadowedSeqs.at(-1) ||
    !isDeepStrictEqual(m.surfaceOp, { op: "replace", startSeq: shadowedRange.start, endSeq: shadowedRange.end }) ||
    !isDeepStrictEqual(m.sourceEventSeqs, [a.seq, p.seq, ...shadowedSeqs]) ||
    !isDeepStrictEqual(p.data, { shadowedSeqs, shadowedRange, shadowedTokenCount })
  )
    return;
  return {
    ...p,
    type: "compaction/summary",
    data: {
      ...p.data,
      compactionId,
      summary: content.slice(1),
      provider: "local",
      model: "spine-extract",
    },
  };
}

function privateStage(path, bytes) {
  const fd = fs.openSync(path, "wx", 0o600);
  try {
    tightenCreatedShadow(path, fd);
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function snapshot(file) {
  const st = fs.lstatSync(file, { bigint: true });
  if (!st.isFile() || st.nlink !== 1n) throw Error("Expected a regular, unlinked session file");
  return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs];
}

async function acquireLease(dir, id) {
  if (process.platform === "win32") return acquireWindowsSessionLease(dir, id);
  const { tryLockExclusive } = await loadSessionLock();
  const path = join(dir, "session.lock");
  const lock = fs.openSync(path, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
  try {
    await tryLockExclusive(lock);
    const held = fs.fstatSync(lock, { bigint: true }),
      current = fs.lstatSync(path, { bigint: true });
    if (!held.isFile() || held.nlink !== 1n || held.ino !== current.ino || held.dev !== current.dev)
      throw Error("Session lock identity changed");
    return () => fs.closeSync(lock);
  } catch (error) {
    fs.closeSync(lock);
    throw error;
  }
}

async function one(file, dryRun) {
  const before = snapshot(file);
  const original = fs.readFileSync(file);
  const { lines, rows } = decode(original);
  const sequences = [];
  for (let i = 1; i + 3 < rows.length; i++) {
    const fixed = replacement(rows[i], rows[i + 1], rows[i + 2], rows[i + 3]);
    if (!fixed) continue;
    sequences.push(rows.slice(i, i + 4).map((e) => e.seq));
    lines[i + 1] = JSON.stringify(fixed);
  }
  const result = { file, session: rows[0].id, sequences, dryRun };
  if (!sequences.length) {
    await validateV4(original);
    return result;
  }
  const encode = (line) =>
    zstdCompressSync(line + "\n", {
      params: { [constants.ZSTD_c_checksumFlag]: 1 },
    });
  // DSH listing reads only the first frame, which must contain the header.
  const bytes = Buffer.concat([encode(lines[0]), encode(lines.slice(1).join("\n"))]);
  await validateV4(bytes);
  if (dryRun) return result;
  const release = await acquireLease(dirname(file), rows[0].id);
  const stage = file + "." + randomUUID() + ".tmp";
  const backup = file + ".bak-" + Date.now();
  const unchanged = () => {
    if (!isDeepStrictEqual(snapshot(file), before) || !fs.readFileSync(file).equals(original))
      throw Error("Session changed during repair");
  };
  try {
    unchanged();
    privateStage(stage, original);
    fs.linkSync(stage, backup); // atomic no-clobber publication
    fs.unlinkSync(stage);
    if (!fs.readFileSync(backup).equals(original)) throw Error("Backup verification failed");
    privateStage(stage, bytes);
    const staged = snapshot(stage);
    const candidate = fs.readFileSync(stage);
    if (!candidate.equals(bytes)) throw Error("Staged bytes changed");
    await validateV4(candidate);
    unchanged();
    if (!isDeepStrictEqual(snapshot(stage), staged)) throw Error("Staged identity changed");
    fs.renameSync(stage, file);
    return { ...result, backup };
  } finally {
    try {
      fs.rmSync(stage, { force: true });
    } finally {
      await release();
    }
  }
}

function* targets(path) {
  const st = fs.lstatSync(path);
  if (st.isSymbolicLink()) throw Error("Refusing symbolic link");
  if (!st.isDirectory()) {
    if (basename(path) !== filename) throw Error("Expected " + filename);
    yield path;
    return;
  }
  for (const entry of fs.readdirSync(path, { withFileTypes: true })) {
    if (entry.isDirectory() || entry.name === filename) yield* targets(join(path, entry.name));
  }
}

export async function repairV4(argv) {
  const dry = argv.includes("--dry-run");
  const args = argv.filter((s) => s !== "--dry-run");
  if (args.length !== 1 || args[0].startsWith("-")) throw Error("Usage: repair-v4 [--dry-run] <file-or-dir>");
  let count = 0;
  for (const file of targets(resolve(args[0]))) {
    console.log(JSON.stringify(await one(file, dry)));
    count++;
  }
  if (!count) throw Error("No V4 session logs found");
}
