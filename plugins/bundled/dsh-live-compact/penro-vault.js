// Derived from Penro Loop v1.1.0 by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see NOTICE and LICENSE-PENRO. Adapted for DSH Live Compact.
import fs from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  sessionDir,
  shadowDirectory,
  shadowMaxBytes,
  saveShadowTransaction,
  directoryIdentity,
  tightenShadow,
  shadowFileIdentity,
  withShadowRoot,
  ensureShadowDir,
} from "./shadow.js";
import { readRawToolResult } from "./raw.js";
import { validArchiveId, validId } from "./penro-ids.js";

const digest = (value) => createHash("sha256").update(value).digest("hex");
export { validId };
const denied = () => {
  throw Error("Unknown or unavailable session archive");
};

function location(session, target) {
  const sid = session.id;
  if (!validId(sid)) denied();
  const root = shadowDirectory();
  const dir = sessionDir(root, sid);
  const [kind, id] = target.split(":");
  if (!validArchiveId(kind, id)) denied();
  const name =
    kind === "ingress"
      ? "ingress-" + digest(JSON.stringify([sid, id]))
      : kind === "fold" && /^[a-f0-9-]{36}$/.test(id)
        ? "fold-" + id
        : denied();
  return {
    root,
    dir,
    sid,
    file: join(dir, name + (kind === "fold" ? ".txt" : ".raw")),
    meta: join(dir, name + ".json"),
  };
}

function readPrivate(root, dir, path) {
  for (const folder of [root, dir]) {
    if (!fs.lstatSync(folder).isDirectory()) denied();
    tightenShadow(folder, "dir");
  }
  const parent = directoryIdentity(dir);
  const entry = fs.lstatSync(path);
  if (!entry.isFile() || entry.nlink !== 1 || entry.size > shadowMaxBytes()) denied();
  tightenShadow(path, "file");
  const fd = fs.openSync(
    path,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0),
  );
  try {
    const identity = shadowFileIdentity(path, fd);
    if (!identity || !parent || directoryIdentity(dir) !== parent) denied();
    const text = fs.readFileSync(fd, "utf8");
    if (directoryIdentity(dir) !== parent || shadowFileIdentity(path, fd) !== identity) denied();
    return text;
  } finally {
    fs.closeSync(fd);
  }
}

// The metadata is the commit record. Both immutable files share the root
// rotation lock and the same ACL and byte ledger as conventional backups.
export function archive(engine, agent, target, text, extra = {}) {
  const { root, dir, sid, file, meta } = location(agent.session, target);
  const record = JSON.stringify({ ...extra, sid, target, sha256: digest(text), bytes: Buffer.byteLength(text) });
  const cap = shadowMaxBytes();
  if (Buffer.byteLength(record) + Buffer.byteLength(text) > cap || !text.isWellFormed()) denied();
  const protection = engine.shadowProtection(engine.stateFor(agent), agent.session);
  ensureShadowDir(root);
  ensureShadowDir(dir);
  return withShadowRoot(root, () => {
    const save = (path, body, reserveBytes = 0) => {
      const result = saveShadowTransaction({
        ...protection,
        shadow: root,
        sessionKey: sid,
        file: path,
        body,
        reserveBytes,
        required: true,
        cap,
      });
      if (!result.ok) denied();
    };
    // Admit both files under the same root lock before the first eviction.
    if (fs.existsSync(file) || fs.existsSync(meta)) denied();
    save(file, text, Buffer.byteLength(record));
    const identity = shadowFileIdentity(file);
    try {
      save(meta, record);
    } catch (error) {
      if (identity && shadowFileIdentity(file) === identity) fs.unlinkSync(file);
      throw error;
    }
    return { file, meta };
  });
}

export function loadArchive(session, target) {
  const { root, dir, sid, file, meta } = location(session, target);
  const record = JSON.parse(readPrivate(root, dir, meta));
  if (record.sid !== sid || record.target !== target) denied();
  const text = readPrivate(root, dir, file);
  if (record.bytes !== Buffer.byteLength(text) || record.sha256 !== digest(text)) denied();
  return { record, text };
}

function lookup(session, target) {
  const match = /^(?:(ingress|cut|fold):)?([^:]+)(:catalog)?$/.exec(target);
  if (!match || !validId(session.id)) denied();
  const [, kind, id, catalog] = match;
  if (!validArchiveId(kind ?? "ingress", id)) denied();
  if (catalog && kind !== "fold") denied();
  if (kind === "ingress" || kind === "fold") {
    const data = loadArchive(session, kind + ":" + id);
    return catalog ? data.record.catalog : data.text;
  }
  const root = shadowDirectory(),
    dir = sessionDir(root, session.id);
  const events = session.snapshotEvents();
  if (kind === "cut") {
    const source = events.find(
      (e) =>
        e.type === "user/message" &&
        e.data.source?.kind === "spine-checkpoint" &&
        e.data.source.compactionId === id,
    )?.data.source;
    if (!/^cut-\d+-[a-f0-9]{8}\.txt$/.test(source?.backupName)) denied();
    const body = readPrivate(root, dir, join(dir, source.backupName));
    const header = "# spine-session " + session.id + "\n";
    if (!body.startsWith(header)) denied();
    return body.slice(header.length);
  }
  const event = events.find((e) => e.type === "tool/result" && e.data.message.toolCallId === id);
  if (!event) denied();
  // A later cut captures only the preview. The original event authorizes
  // lookup even after replacement; corrupt ingress metadata must fail closed.
  const ingress = "ingress:" + id;
  if (fs.existsSync(location(session, ingress).meta)) return loadArchive(session, ingress).text;
  const original = event.data.message.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n");
  if (!fs.lstatSync(root).isDirectory() || !fs.lstatSync(dir).isDirectory()) denied();
  const expectedDirIdentity = directoryIdentity(dir);
  if (!expectedDirIdentity) denied();
  // On a cold Windows reader our first directory ACL setup changes ctime.
  // Do that before the guarded read takes its snapshot, keeping the original
  // directory identity and all normal file and change checks.
  if (process.platform === "win32") tightenShadow(dir, "dir");
  const raw = readRawToolResult({
    dir,
    toolCallId: id,
    expectedDirIdentity,
    includeText: true,
  });
  if (!raw.ok || raw.text !== original) denied();
  return raw.text;
}

export function readArchive(session, args, estimate) {
  const { target, query, limit = 160, column = 0 } = args;
  if (
    typeof target !== "string" ||
    target.length > 300 ||
    (query !== undefined && (typeof query !== "string" || query.length > 512))
  )
    denied();
  const [, key, first, last] = /^([^#]+)(?:#L(\d+)(?:-L(\d+))?)?$/.exec(target) || [];
  const offset = args.offset ?? Number(first ?? 1);
  if (!key || ![offset, limit, column].every(Number.isSafeInteger) || offset < 1 || limit < 1 || column < 0)
    denied();
  const lines = lookup(session, key).split("\n");
  const end = Math.min(lines.length, Number(last ?? first ?? lines.length));
  if (offset > end || (first && offset < Number(first))) denied();
  const result = { target, totalLines: lines.length, offset, nextOffset: null, lines: [] };
  const fits = () => estimate(JSON.stringify(result)) <= 3900;
  for (let i = offset - 1; i < end; i++) {
    if (query && !lines[i].includes(query)) continue;
    if (result.lines.length >= Math.min(500, limit)) {
      result.nextOffset = i + 1;
      break;
    }
    const start = i === offset - 1 ? column : 0;
    const row = { line: i + 1, text: lines[i].slice(start, start + 16000) };
    result.lines.push(row);
    if (start + row.text.length < lines[i].length || !fits()) {
      result.nextOffset = i + 1;
      if (result.lines.length > 1) {
        result.lines.pop();
        break;
      }
      while (!fits() && row.text.length) row.text = row.text.slice(0, Math.floor(row.text.length / 2));
      if (!row.text.isWellFormed()) row.text = row.text.slice(0, -1);
      if (!row.text) denied();
      result.nextColumn = start + row.text.length;
      break;
    }
  }
  return result;
}
