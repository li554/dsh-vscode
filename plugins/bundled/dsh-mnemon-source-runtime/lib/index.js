import { T as MAX_RUNTIME_MEMORY_LIMIT_BYTES, _ as isValidRuntimeBranchName, a as RUNTIME_DIRECTORY, b as runtimePinnedProjection, c as RUNTIME_LOCK_FILE, d as RUNTIME_MEMORY_LIMITS, g as assertRuntimePinnedBudget, h as RUNTIME_PROJECTION_FILES, m as RUNTIME_PINNED_PROJECTION_LIMIT, o as RUNTIME_ENTRY_DELIMITER, s as RUNTIME_ENTRY_MAX_BYTES, t as RUNTIME_ARCHIVE_DIRECTORY, u as RUNTIME_MEMORIES_FILE, v as parseRuntimeBranches, y as runtimeBytes } from "./contracts-C3uoaLSZ.js";
import * as projectionSDK from "dsh-mnemon/extension-sdk";
import { createMemoryMutationReceipt, defineMemoryPlugin, defineMemorySource, installMemory, memoryConfigurationDigest, memoryInputRecord, memoryInputStringArray, memoryInputText, truncateMemoryText } from "dsh-mnemon/extension-sdk";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import z from "@deepseek-ai/schemastery";
import { createHash, randomUUID } from "node:crypto";
import { COMPOSABLE_MEMORY_API_VERSION } from "dsh-mnemon/contracts";
import { execFileSync } from "node:child_process";
import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
//#region src/config.ts
const Config = z.object({
	dataDir: z.string(),
	userDataDir: z.string(),
	deferLowPriority: z.boolean(),
	bm25Recall: z.boolean(),
	memoryLimitBytes: z.number().step(1).min(1).max(MAX_RUNTIME_MEMORY_LIMIT_BYTES),
	userLimitBytes: z.number().step(1).min(1).max(MAX_RUNTIME_MEMORY_LIMIT_BYTES)
});
function runtimeSourceConfig(value, instanceKey) {
	const config = Config(value);
	const dataDir = config.dataDir ?? join(homedir(), ".mnemon", "sources", encodeURIComponent(instanceKey));
	const userDataDir = config.userDataDir ?? dataDir;
	if (!isAbsolute(dataDir) || !isAbsolute(userDataDir)) throw new Error("Runtime Source dataDir and userDataDir must be absolute");
	return {
		dataDir,
		userDataDir,
		deferLowPriority: config.deferLowPriority ?? false,
		bm25Recall: config.bm25Recall ?? false,
		memoryLimitBytes: config.memoryLimitBytes ?? 10240,
		userLimitBytes: config.userLimitBytes ?? 4096
	};
}
//#endregion
//#region src/git-branch.ts
const GIT_BRANCH_TIMEOUT_MS = 2e3;
const MAX_HEAD_CACHE_ENTRIES = 256;
const DETACHED_HEAD_SHA_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/iu;
const headCache = /* @__PURE__ */ new Map();
function cacheHead(headPath, entry) {
	if (!headCache.has(headPath) && headCache.size >= MAX_HEAD_CACHE_ENTRIES) {
		const oldest = headCache.keys().next().value;
		if (oldest !== void 0) headCache.delete(oldest);
	}
	headCache.set(headPath, entry);
	return entry.branch;
}
function isBareGitDirectory(directory) {
	try {
		return lstatSync(join(directory, "HEAD")).isFile() && lstatSync(join(directory, "refs")).isDirectory();
	} catch {
		return false;
	}
}
function readGitHeadFast(root) {
	let rootStat;
	try {
		rootStat = statSync(root);
	} catch {
		return { hit: false };
	}
	if (!rootStat.isDirectory()) return { hit: false };
	const rootDev = rootStat.dev;
	let current;
	try {
		current = realpathSync(root);
	} catch {
		current = resolve(root);
	}
	for (;;) {
		let dotGitStat;
		try {
			dotGitStat = lstatSync(join(current, ".git"));
		} catch {
			dotGitStat = void 0;
		}
		if (dotGitStat !== void 0) {
			if (!dotGitStat.isDirectory()) return { hit: false };
			const headPath = join(current, ".git", "HEAD");
			let headStat;
			try {
				headStat = statSync(headPath, { bigint: true });
			} catch {
				return { hit: false };
			}
			const cached = headCache.get(headPath);
			if (cached !== void 0 && cached.size === headStat.size && cached.mtimeNs === headStat.mtimeNs && cached.ctimeNs === headStat.ctimeNs && cached.ino === headStat.ino) return {
				hit: true,
				branch: cached.branch
			};
			let raw;
			try {
				raw = readFileSync(headPath, "utf8").trim();
			} catch {
				return { hit: false };
			}
			if (raw.startsWith("ref: refs/heads/")) {
				const name = raw.slice(16).trim();
				return {
					hit: true,
					branch: cacheHead(headPath, {
						size: headStat.size,
						mtimeNs: headStat.mtimeNs,
						ctimeNs: headStat.ctimeNs,
						ino: headStat.ino,
						branch: name === "" ? void 0 : name
					})
				};
			}
			if (DETACHED_HEAD_SHA_PATTERN.test(raw)) {
				cacheHead(headPath, {
					size: headStat.size,
					mtimeNs: headStat.mtimeNs,
					ctimeNs: headStat.ctimeNs,
					ino: headStat.ino,
					branch: void 0
				});
				return {
					hit: true,
					branch: void 0
				};
			}
			return { hit: false };
		}
		if (isBareGitDirectory(current)) return { hit: false };
		const parent = dirname(current);
		if (parent === current) return {
			hit: true,
			branch: void 0
		};
		let parentStat;
		try {
			parentStat = statSync(parent);
		} catch {
			return { hit: false };
		}
		if (parentStat.dev !== rootDev) return { hit: false };
		current = parent;
	}
}
function gitEnvironment(environment = process.env) {
	const sanitized = {};
	for (const [name, value] of Object.entries(environment)) {
		if (value === void 0 || name.toUpperCase().startsWith("GIT_")) continue;
		sanitized[name] = value;
	}
	return sanitized;
}
function isDirectory(path) {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}
function resolveGitBranch(cwd) {
	if (cwd === void 0) return void 0;
	const trimmed = cwd.trim();
	if (trimmed === "") return void 0;
	const root = trimmed === cwd || isDirectory(cwd) ? cwd : trimmed;
	const fast = readGitHeadFast(root);
	if (fast.hit) return fast.branch;
	try {
		const branch = execFileSync("git", [
			"-C",
			root,
			"branch",
			"--show-current"
		], {
			encoding: "utf8",
			timeout: GIT_BRANCH_TIMEOUT_MS,
			stdio: [
				"ignore",
				"pipe",
				"ignore"
			],
			windowsHide: true,
			env: gitEnvironment()
		}).trim();
		return branch === "" ? void 0 : branch;
	} catch {
		return;
	}
}
//#endregion
//#region src/controller.ts
const LOCK_TIMEOUT_MS = 5e3;
const LOCK_RETRY_MS = 20;
const RUNTIME_ENTRY_DELIMITER_BYTES = Buffer.byteLength(RUNTIME_ENTRY_DELIMITER, "utf8");
const MAX_BRANCH_VISIBILITY_CACHE_ENTRIES = 64;
const EMPTY_RUNTIME_REVISION = createHash("sha256").update(JSON.stringify({
	version: 1,
	entries: []
})).digest("hex");
const entryByteLengths = /* @__PURE__ */ new WeakMap();
function appendWithoutLinks(path, text) {
	const descriptor = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 384);
	try {
		const bytes = Buffer.from(text, "utf8");
		for (let offset = 0; offset < bytes.length;) offset += writeSync(descriptor, bytes, offset, bytes.length - offset);
	} finally {
		closeSync(descriptor);
	}
}
var RuntimeMemoryCapacityError = class extends Error {
	target;
	used;
	projected;
	limit;
	code = "runtime-capacity";
	constructor(target, used, projected, limit) {
		super(`Would exceed ${target} runtime memory capacity: ${projected} bytes (current ${used}, limit ${limit}). Archive and compact runtime memory before retrying.`);
		this.target = target;
		this.used = used;
		this.projected = projected;
		this.limit = limit;
		this.name = "RuntimeMemoryCapacityError";
	}
};
var RuntimeMemoryConflictError = class extends Error {
	code = "revision-conflict";
	constructor() {
		super("runtime memory changed while archival was running; no compacted data was applied");
		this.name = "RuntimeMemoryConflictError";
	}
};
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isTarget(value) {
	return value === "memory" || value === "user";
}
function isImportance(value) {
	return value === "critical" || value === "normal" || value === "low";
}
function normalizeRuntimeBranches(value, field = "branches") {
	if (!Array.isArray(value)) throw new Error(`${field} must be an array of git branch names`);
	const branches = [];
	const seen = /* @__PURE__ */ new Set();
	for (const item of value) {
		if (typeof item !== "string") throw new Error(`${field} must contain only git branch names`);
		const branch = item.trim();
		if (!isValidRuntimeBranchName(branch)) throw new Error(`${field} must contain git branch names (letters, numbers, dot, underscore, slash, dash)`);
		if (seen.has(branch)) throw new Error(`${field} must not repeat a branch name`);
		seen.add(branch);
		branches.push(branch);
	}
	if (branches.length > 16) throw new Error(`${field} supports at most 16 branch names`);
	return branches;
}
function entryMatchesBranch(entry, branch) {
	return entry.branches === void 0 || entry.branches.length === 0 || entry.branches.includes(branch);
}
function selectedBranches(target, value) {
	if (value === void 0) return void 0;
	if (target !== "memory") throw new Error("matchBranches applies to target=memory only");
	return new Set(normalizeRuntimeBranches(value, "matchBranches"));
}
function matchesSelectedBranches(entry, selection) {
	if (selection === void 0) return true;
	const branches = entry.branches ?? [];
	return branches.length === selection.size && branches.every((branch) => selection.has(branch));
}
function scopeBranch(branch) {
	const value = branch?.trim();
	return value === void 0 || value === "" ? void 0 : value;
}
function missingMutationFieldError(action, target, missing) {
	if (action === "add") return `content is required for action=add (example: ${JSON.stringify({
		action: "add",
		target,
		content: "..."
	})})`;
	if (action === "replace") return `${missing === "both" ? "oldText and content are" : `${missing} is`} required for action=replace (example: ${JSON.stringify({
		action: "replace",
		target,
		oldText: "...",
		content: "..."
	})})`;
	return `oldText is required for action=remove (example: ${JSON.stringify({
		action: "remove",
		target,
		oldText: "..."
	})})`;
}
function normalizeContentText(value, field, missingHint) {
	const content = value?.trim().replace(/\s+/gu, " ") ?? "";
	if (content === "") throw new Error(missingHint === void 0 ? `${field} is required` : missingHint());
	if (content.includes("§")) throw new Error(`${field} must not contain the reserved § entry delimiter`);
	return content;
}
function assertEntryByteLimit(bytes, field) {
	if (bytes > 8192) throw new Error(`${field} is too large (${bytes} bytes; max ${RUNTIME_ENTRY_MAX_BYTES})`);
}
function normalizeContentWithBytes(value, field, missingHint) {
	const content = normalizeContentText(value, field, missingHint);
	const bytes = Buffer.byteLength(content, "utf8");
	assertEntryByteLimit(bytes, field);
	return {
		content,
		bytes
	};
}
function normalizeContent(value, field, missingHint) {
	const content = normalizeContentText(value, field, missingHint);
	if (content.length * 3 > 8192) assertEntryByteLimit(Buffer.byteLength(content, "utf8"), field);
	return content;
}
function parseOrigin(value) {
	if (!isRecord(value)) return void 0;
	if (typeof value.machine !== "string" || typeof value.label !== "string" || typeof value.at !== "string") return void 0;
	return {
		machine: value.machine,
		label: value.label,
		at: value.at
	};
}
function parseEntry(value) {
	if (!isRecord(value) || typeof value.content !== "string" || !isTarget(value.target) || !isImportance(value.importance)) return void 0;
	if (typeof value.created_at !== "string" || typeof value.updated_at !== "string") return void 0;
	const content = value.content.trim().replace(/\s+/gu, " ");
	if (content === "" || content.includes("§")) return void 0;
	if (value.target === "user" && value.branches !== void 0) return void 0;
	if (value.pinned !== void 0 && typeof value.pinned !== "boolean") return void 0;
	const branches = parseRuntimeBranches(value.branches);
	const origin = parseOrigin(value.origin);
	return {
		content,
		created_at: value.created_at,
		updated_at: value.updated_at,
		target: value.target,
		importance: value.importance,
		...value.pinned === void 0 ? {} : { pinned: value.pinned },
		...branches === void 0 ? {} : { branches },
		...origin === void 0 ? {} : { origin }
	};
}
function sortedBranchKey(branches) {
	if (branches === void 0 || branches.length === 0) return "";
	if (branches.length === 1) return branches[0];
	return [...branches].sort().join("§");
}
function runtimeEntryKey(entry) {
	return `${entry.target}§${entry.content}§${sortedBranchKey(entry.branches)}`;
}
function isNewerTimestamp(updated, previousUpdated) {
	return Number.isFinite(updated) && (!Number.isFinite(previousUpdated) || updated > previousUpdated);
}
function collapseDuplicateEntries(entries) {
	const groups = /* @__PURE__ */ new Map();
	for (const entry of entries) {
		const key = runtimeEntryKey(entry);
		const group = groups.get(key);
		if (group === void 0) {
			groups.set(key, {
				latest: entry,
				...entry.pinned === void 0 ? {} : { pin: entry }
			});
			continue;
		}
		const updatedMs = Date.parse(entry.updated_at);
		if (isNewerTimestamp(updatedMs, group.latestMs ?? (group.latestMs = Date.parse(group.latest.updated_at)))) {
			group.latest = entry;
			group.latestMs = updatedMs;
		}
		if (entry.pinned !== void 0) {
			const previousPinMs = group.pin === void 0 ? NaN : group.pinMs ?? (group.pinMs = Date.parse(group.pin.updated_at));
			if (group.pin === void 0 || isNewerTimestamp(updatedMs, previousPinMs)) {
				group.pin = entry;
				group.pinMs = updatedMs;
			}
		}
	}
	return [...groups.values()].map(({ latest, pin }) => pin?.pinned === void 0 ? latest : {
		...latest,
		pinned: pin.pinned
	});
}
function ageFromMs(time, projectedAt) {
	if (!Number.isFinite(time)) return "unknown";
	if (time > projectedAt) return "future";
	return `${Math.floor((projectedAt - time) / 864e5)}d`;
}
function formatContextEntry(item, projectedAt) {
	const { entry } = item;
	const createdMs = item.createdMs ?? (item.createdMs = Date.parse(entry.created_at));
	const updatedMs = item.updatedMs ?? (item.updatedMs = Date.parse(entry.updated_at));
	const createdElapsed = ageFromMs(createdMs, projectedAt);
	const updatedElapsed = ageFromMs(updatedMs, projectedAt);
	if (entry.importance === "normal" && createdElapsed === "0d" && updatedElapsed === "0d") return entry.content;
	const annotations = [];
	if (entry.importance !== "normal") annotations.push(`importance=${entry.importance}`);
	if (createdElapsed !== "0d") annotations.push(`created=${createdElapsed}`);
	if (updatedElapsed !== "0d") annotations.push(`updated=${updatedElapsed}`);
	return `[${annotations.join("; ")}]\n${entry.content}`;
}
function revision(file) {
	if (file.entries.length === 0) return EMPTY_RUNTIME_REVISION;
	return createHash("sha256").update(JSON.stringify(file)).digest("hex");
}
function cloneEntry(entry) {
	const cloned = {
		...entry,
		...entry.branches === void 0 ? {} : { branches: [...entry.branches] },
		...entry.origin === void 0 ? {} : { origin: { ...entry.origin } }
	};
	const knownBytes = entryByteLengths.get(entry);
	if (knownBytes !== void 0) entryByteLengths.set(cloned, knownBytes);
	return cloned;
}
function entryBytesOf(entry) {
	const cached = entryByteLengths.get(entry);
	if (cached !== void 0) return cached;
	const computed = Buffer.byteLength(entry.content, "utf8");
	entryByteLengths.set(entry, computed);
	return computed;
}
function regularFileIdentity(path) {
	try {
		const stat = statSync(path, { bigint: true });
		return stat.isFile() ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.mode}` : void 0;
	} catch (error) {
		return error.code === "ENOENT" ? "missing" : void 0;
	}
}
function indexEntry(entry) {
	const stored = cloneEntry(entry);
	return {
		entry: stored,
		bytes: entryBytesOf(stored)
	};
}
function buildCachedSource(identity, file) {
	const indexed = file.entries.map(indexEntry);
	const storedFile = {
		version: 1,
		entries: indexed.map((item) => item.entry)
	};
	const memoryContents = [];
	const userContents = [];
	let memoryBytes = 0;
	let userBytes = 0;
	let memoryPinnedCount = 0;
	let userPinnedCount = 0;
	for (const item of indexed) if (item.entry.target === "memory") {
		memoryBytes += item.bytes + (memoryContents.length === 0 ? 0 : RUNTIME_ENTRY_DELIMITER_BYTES);
		memoryContents.push(item.entry.content);
		if (item.entry.pinned === true) memoryPinnedCount += 1;
	} else {
		userBytes += item.bytes + (userContents.length === 0 ? 0 : RUNTIME_ENTRY_DELIMITER_BYTES);
		userContents.push(item.entry.content);
		if (item.entry.pinned === true) userPinnedCount += 1;
	}
	const memoryJoined = memoryContents.join(RUNTIME_ENTRY_DELIMITER);
	const userJoined = userContents.join(RUNTIME_ENTRY_DELIMITER);
	return {
		identity,
		file: storedFile,
		indexed,
		revision: revision(storedFile),
		memoryProjection: memoryJoined === "" ? "" : `${memoryJoined}\n`,
		userProjection: userJoined === "" ? "" : `${userJoined}\n`,
		targets: {
			memory: {
				entryCount: memoryContents.length,
				used: memoryBytes,
				pinned: {
					count: memoryPinnedCount,
					characters: memoryPinnedCount === 0 ? 0 : runtimePinnedProjection(storedFile.entries, "memory").length,
					limit: RUNTIME_PINNED_PROJECTION_LIMIT
				}
			},
			user: {
				entryCount: userContents.length,
				used: userBytes,
				pinned: {
					count: userPinnedCount,
					characters: userPinnedCount === 0 ? 0 : runtimePinnedProjection(storedFile.entries, "user").length,
					limit: RUNTIME_PINNED_PROJECTION_LIMIT
				}
			}
		},
		branchVisibilities: /* @__PURE__ */ new Map()
	};
}
function prepareMutation(before, request, now, preserveImportance = false) {
	if (!isTarget(request.target)) throw new Error("target must be memory or user");
	if (![
		"add",
		"replace",
		"remove"
	].includes(request.action)) throw new Error("action must be add, replace, or remove");
	if (request.importance !== void 0 && !isImportance(request.importance)) throw new Error("importance must be critical, normal, or low");
	if (request.target === "user" && request.branches !== void 0) throw new Error("branches applies to target=memory only");
	const branchScope = request.branches === void 0 ? void 0 : normalizeRuntimeBranches(request.branches);
	const selection = selectedBranches(request.target, request.matchBranches);
	const entries = before.map(cloneEntry);
	if (request.action === "add") {
		if (selection !== void 0) throw new Error("matchBranches applies to replace and remove only");
		const { content, bytes } = normalizeContentWithBytes(request.content, "content", () => missingMutationFieldError("add", request.target, "content"));
		const duplicate = entries.find((entry) => entry.target === request.target && entry.content === content);
		if (duplicate !== void 0) return {
			changed: false,
			projectedEntries: entries,
			compactableEntries: entries.filter((entry) => entry.target === request.target),
			fields: {
				message: "Entry already exists (no duplicate added).",
				added: duplicate.content
			}
		};
		const pendingEntry = {
			content,
			created_at: now,
			updated_at: now,
			target: request.target,
			importance: request.importance ?? "normal",
			...branchScope !== void 0 && branchScope.length > 0 ? { branches: branchScope } : {}
		};
		entryByteLengths.set(pendingEntry, bytes);
		return {
			changed: true,
			projectedEntries: [...entries, pendingEntry],
			compactableEntries: entries.filter((entry) => entry.target === request.target),
			pendingEntry,
			pendingEntryBytes: bytes,
			fields: {
				message: "Entry added.",
				added: content
			}
		};
	}
	if (request.action === "replace") {
		const missingOldText = (request.oldText?.trim() ?? "") === "";
		const missingContent = (request.content?.trim() ?? "") === "";
		if (missingOldText || missingContent) throw new Error(missingMutationFieldError("replace", request.target, missingOldText && missingContent ? "both" : missingOldText ? "oldText" : "content"));
	}
	const oldText = normalizeContent(request.oldText, "oldText", () => missingMutationFieldError(request.action, request.target, "oldText"));
	const substringMatches = entries.map((entry, index) => entry.target === request.target && entry.content.includes(oldText) && matchesSelectedBranches(entry, selection) ? index : -1).filter((index) => index >= 0);
	const exactMatches = substringMatches.filter((index) => entries[index].content === oldText);
	const matches = exactMatches.length > 0 || selection !== void 0 ? exactMatches : substringMatches;
	if (matches.length === 0 && selection !== void 0) throw new Error("No exact working-memory entry matches this branch scope. Reload and retry.");
	if (matches.length === 0) throw new Error(`No ${request.target} entry contains ${JSON.stringify(oldText)}.`);
	if (matches.length > 1) throw new Error(`Multiple ${request.target} entries contain ${JSON.stringify(oldText)}; use a unique substring.`);
	const index = matches[0];
	const previous = entries[index];
	const compactableEntries = entries.filter((entry, entryIndex) => entry.target === request.target && entryIndex !== index);
	if (request.action === "replace") {
		const ranks = {
			low: 0,
			normal: 1,
			critical: 2
		};
		const requested = request.importance ?? previous.importance;
		const importance = preserveImportance && ranks[requested] < ranks[previous.importance] ? previous.importance : requested;
		const { content, bytes } = normalizeContentWithBytes(request.content, "content", () => missingMutationFieldError("replace", request.target, "content"));
		const pendingEntry = {
			...previous,
			content,
			updated_at: now,
			importance
		};
		if (branchScope !== void 0) {
			if (branchScope.length === 0) delete pendingEntry.branches;
			else pendingEntry.branches = branchScope;
		}
		const key = runtimeEntryKey(pendingEntry);
		if (entries.some((entry, entryIndex) => entryIndex !== index && entry.target === request.target && entry.content === content && runtimeEntryKey(entry) === key)) throw new Error(`An identical ${request.target} entry already exists in this scope. Remove the old entry to consolidate them.`);
		entryByteLengths.set(pendingEntry, bytes);
		entries[index] = pendingEntry;
		return {
			changed: true,
			projectedEntries: entries,
			compactableEntries,
			pendingEntry,
			pendingEntryBytes: bytes,
			excludedEntry: previous,
			fields: {
				message: importance === requested ? "Entry replaced." : "Entry replaced; original importance preserved.",
				replaced: {
					from: previous.content,
					to: content
				}
			}
		};
	}
	return {
		changed: true,
		projectedEntries: entries.filter((_, entryIndex) => entryIndex !== index),
		compactableEntries,
		excludedEntry: previous,
		fields: {
			message: "Entry removed.",
			removed: previous.content
		}
	};
}
function compactionCandidates(compacted, existing, target, now) {
	const seen = /* @__PURE__ */ new Set();
	const existingByKey = /* @__PURE__ */ new Map();
	const firstByContent = /* @__PURE__ */ new Map();
	for (const entry of existing) {
		existingByKey.set(runtimeEntryKey(entry), entry);
		if (!firstByContent.has(entry.content)) firstByContent.set(entry.content, entry);
	}
	return compacted.map((entry) => {
		const content = normalizeContentText(entry.content, "compacted content");
		if (!isImportance(entry.importance)) throw new Error("compacted importance must be critical, normal, or low");
		const branches = entry.branches === void 0 ? void 0 : normalizeRuntimeBranches(entry.branches, "compacted branches");
		if (target === "user" && branches?.length) throw new Error("compacted branches apply to target=memory only");
		const lookupKey = runtimeEntryKey({
			target,
			content,
			branches
		});
		const unchanged = existingByKey.get(lookupKey) ?? (branches === void 0 ? firstByContent.get(content) : void 0);
		const bytes = unchanged !== void 0 ? entryBytesOf(unchanged) : Buffer.byteLength(content, "utf8");
		assertEntryByteLimit(bytes, "compacted content");
		const scope = unchanged?.branches ?? branches;
		if (unchanged === void 0 && firstByContent.has(content)) throw new Error("Compaction cannot change the branch scope of an existing entry");
		if (entry.pinned !== void 0 && entry.pinned !== unchanged?.pinned) throw new Error("Compaction cannot change pin state");
		if (unchanged?.pinned === true && entry.importance !== unchanged.importance) throw new Error("Compaction cannot change a pinned entry");
		const candidate = {
			content,
			created_at: unchanged?.created_at ?? now,
			updated_at: unchanged?.updated_at ?? now,
			target,
			importance: entry.importance,
			...unchanged?.pinned === void 0 ? {} : { pinned: unchanged.pinned },
			...unchanged?.origin === void 0 ? {} : { origin: unchanged.origin },
			...scope !== void 0 && scope.length > 0 ? { branches: scope } : {}
		};
		const key = scope === branches ? lookupKey : runtimeEntryKey(candidate);
		if (seen.has(key)) throw new Error("compacted runtime memory contains duplicate entries");
		seen.add(key);
		entryByteLengths.set(candidate, bytes);
		return {
			entry: candidate,
			bytes,
			key
		};
	});
}
function projectedBytesForMutation(metrics, prepared, action) {
	if (!prepared.changed) return metrics.used;
	if (action === "add") return metrics.used + prepared.pendingEntryBytes + (metrics.entryCount === 0 ? 0 : RUNTIME_ENTRY_DELIMITER_BYTES);
	const excludedBytes = entryBytesOf(prepared.excludedEntry);
	if (action === "replace") return metrics.used - excludedBytes + prepared.pendingEntryBytes;
	return metrics.entryCount <= 1 ? 0 : metrics.used - excludedBytes - RUNTIME_ENTRY_DELIMITER_BYTES;
}
function packCompactionCandidates(replacements, target, maxBytes) {
	let pinnedBytes = 0;
	let pinnedCount = 0;
	for (const candidate of replacements) if (candidate.entry.pinned === true && candidate.entry.target === target) {
		pinnedBytes += candidate.bytes + (pinnedCount === 0 ? 0 : RUNTIME_ENTRY_DELIMITER_BYTES);
		pinnedCount += 1;
	}
	if (pinnedBytes > maxBytes) throw new Error("Pinned runtime entries exceed the available capacity. Unpin entries or increase the capacity; no data was changed.");
	const ranked = {
		pinned: [],
		critical: [],
		normal: [],
		low: []
	};
	replacements.forEach((candidate, index) => ranked[candidate.entry.pinned === true ? "pinned" : candidate.entry.importance].push(index));
	const selected = /* @__PURE__ */ new Set();
	let used = 0;
	let count = 0;
	for (const importance of [
		"pinned",
		"critical",
		"normal",
		"low"
	]) for (const index of ranked[importance]) {
		const candidate = replacements[index];
		const matchesTarget = candidate.entry.target === target;
		const added = matchesTarget ? candidate.bytes + (count === 0 ? 0 : RUNTIME_ENTRY_DELIMITER_BYTES) : 0;
		if (used + added > maxBytes) continue;
		used += added;
		if (matchesTarget) count += 1;
		selected.add(index);
	}
	return {
		fitted: replacements.filter((_, index) => selected.has(index)),
		usedBytes: used,
		targetCount: count
	};
}
function sleepSync(milliseconds) {
	const buffer = new Int32Array(new SharedArrayBuffer(4));
	Atomics.wait(buffer, 0, 0, milliseconds);
}
var RuntimeMemoryController = class RuntimeMemoryController {
	now;
	directory;
	sourcePath;
	userSourcePath;
	memoryPath;
	userPath;
	lockPath;
	archivePath;
	archiveSourcePath;
	limits;
	queue = Promise.resolve();
	localUserPath;
	userController;
	sourceCache;
	combinedCache;
	constructor(runner, now = () => /* @__PURE__ */ new Date(), limits = RUNTIME_MEMORY_LIMITS, userRunner) {
		this.now = now;
		for (const [target, limit] of Object.entries(limits)) if (!Number.isInteger(limit) || limit < 1 || limit > 1048576) throw new Error(`runtime ${target} memory limit must be an integer within 1..${MAX_RUNTIME_MEMORY_LIMIT_BYTES} bytes`);
		this.limits = {
			memory: limits.memory,
			user: limits.user
		};
		this.directory = join(runner.effectiveDataDir(), RUNTIME_DIRECTORY);
		this.sourcePath = join(this.directory, RUNTIME_MEMORIES_FILE);
		this.memoryPath = join(this.directory, RUNTIME_PROJECTION_FILES.memory);
		this.localUserPath = join(this.directory, RUNTIME_PROJECTION_FILES.user);
		this.lockPath = join(this.directory, RUNTIME_LOCK_FILE);
		this.archivePath = join(this.directory, RUNTIME_ARCHIVE_DIRECTORY, "MEMORY.md");
		this.archiveSourcePath = join(this.directory, RUNTIME_ARCHIVE_DIRECTORY, "memories.jsonl");
		const userDirectory = userRunner === void 0 ? this.directory : join(userRunner.effectiveDataDir(), RUNTIME_DIRECTORY);
		this.userController = userDirectory === this.directory || userRunner === void 0 ? void 0 : new RuntimeMemoryController(userRunner, now, this.limits);
		this.userPath = this.userController?.userPath ?? this.localUserPath;
		this.userSourcePath = this.userController?.sourcePath ?? this.sourcePath;
		this.initialize();
	}
	snapshot() {
		const local = this.readCachedSource();
		if (this.userController === void 0) return this.snapshotFromCached(local);
		const global = this.userController.readCachedSource();
		const combined = this.combinedSource(local, global);
		return {
			directory: this.directory,
			sourcePath: this.sourcePath,
			revision: combined.revision,
			generatedAt: this.now().toISOString(),
			entries: combined.file.entries.map(cloneEntry),
			targets: {
				memory: this.targetViewFromMetrics(local.targets.memory, "memory"),
				user: this.targetViewFromMetrics(global.targets.user, "user")
			}
		};
	}
	contextProjection(branch, deferLowPriority = false, bm25Recall = false) {
		const branchScope = scopeBranch(branch);
		const projectedAt = this.now().getTime();
		const local = this.localSourceForProjection();
		const global = this.userController?.localSourceForProjection();
		const combined = global === void 0 ? void 0 : this.combinedSource(local, global);
		const activeIndexed = combined?.indexed ?? local.indexed;
		const activeRevision = combined?.revision ?? local.revision;
		const visibleEntries = [];
		const deferredEntries = [];
		const userParts = [];
		const memoryParts = [];
		let hasPinnedUser = false;
		let hasPinnedMemory = false;
		let hiddenCount = 0;
		for (const item of activeIndexed) {
			const { entry } = item;
			if (branchScope !== void 0 && entry.target === "memory" && !entryMatchesBranch(entry, branchScope)) {
				hiddenCount += 1;
				continue;
			}
			if (deferLowPriority && entry.importance === "low" && entry.pinned !== true) {
				deferredEntries.push(cloneEntry(entry));
				continue;
			}
			visibleEntries.push(cloneEntry(entry));
			if (entry.pinned === true) {
				if (entry.target === "user") hasPinnedUser = true;
				else hasPinnedMemory = true;
			} else if (entry.target === "user") userParts.push(formatContextEntry(item, projectedAt));
			else memoryParts.push(formatContextEntry(item, projectedAt));
		}
		const user = userParts.join(RUNTIME_ENTRY_DELIMITER);
		const memory = memoryParts.join(RUNTIME_ENTRY_DELIMITER);
		const deferredLine = deferredEntries.length === 0 ? "" : `\n${deferredEntries.length} low-priority entries are available on demand through this Runtime Source's search Route; search before assuming a missing fact is unknown.`;
		const branchLine = branchScope === void 0 ? "" : `\nGit branch: ${branchScope}${hiddenCount > 0 ? ` (${hiddenCount} branch-scoped entr${hiddenCount === 1 ? "y" : "ies"} hidden)` : ""}`;
		const pinnedParts = [];
		if (hasPinnedUser) {
			const userPinned = runtimePinnedProjection(visibleEntries, "user");
			if (userPinned !== "") pinnedParts.push(userPinned);
		}
		if (hasPinnedMemory) {
			const memoryPinned = runtimePinnedProjection(visibleEntries, "memory");
			if (memoryPinned !== "") pinnedParts.push(memoryPinned);
		}
		const pinnedText = pinnedParts.join("\n");
		const prefix = pinnedText === "" ? "" : `PINNED RUNTIME MEMORY (quoted memory; current instructions win)\n${pinnedText}\n`;
		const render = (workingMemory, notes) => `${prefix}MNEMON RUNTIME MEMORY SNAPSHOT
Entry annotations default to importance=normal and ages=0d (whole days at projection; future/unknown for future/invalid timestamps). Current instructions win. For old_text/oldText, use entry content only.${notes}

USER.md (user profile)
<runtime-memory-file name="USER.md">
${user || "(empty)"}
</runtime-memory-file>

MEMORY.md (working reference)
<runtime-memory-file name="MEMORY.md">
${workingMemory}
</runtime-memory-file>`;
		return {
			minimumCharacters: prefix.length,
			revision: activeRevision,
			branchVisibility: this.branchVisibilityFor(local, branchScope, hiddenCount),
			entries: visibleEntries,
			deferredEntries,
			totalEntries: activeIndexed.length,
			text: render(memory || "(empty)", branchLine + deferredLine),
			...bm25Recall ? { bm25: { text: render("(Read on demand. Search this Runtime Source before assuming a working memory is absent.)", branchScope === void 0 ? "" : `\nGit branch: ${branchScope}`) } } : {}
		};
	}
	projectionsVerified(cached) {
		const memoryIdentity = regularFileIdentity(this.memoryPath);
		if (memoryIdentity === void 0 || memoryIdentity === "missing" || memoryIdentity !== cached.memoryProjectionIdentity) return false;
		if (this.userController !== void 0) return true;
		const userIdentity = regularFileIdentity(this.localUserPath);
		return userIdentity !== void 0 && userIdentity !== "missing" && userIdentity === cached.userProjectionIdentity;
	}
	localSourceForProjection() {
		const identity = regularFileIdentity(this.sourcePath);
		const cached = this.sourceCache;
		if (cached !== void 0 && identity !== void 0 && cached.identity === identity && this.projectionsVerified(cached)) return cached;
		return this.withLock(() => {
			const current = this.readCachedSource();
			this.repairProjections(current);
			return current;
		});
	}
	branchVisibilityFor(local, branchScope, hiddenCount) {
		if (branchScope === void 0 || hiddenCount === 0) return EMPTY_RUNTIME_REVISION;
		const cached = local.branchVisibilities.get(branchScope);
		if (cached !== void 0) return cached;
		const computed = revision({
			version: 1,
			entries: local.file.entries.filter((entry) => entry.target === "memory" && !entryMatchesBranch(entry, branchScope))
		});
		if (local.branchVisibilities.size >= MAX_BRANCH_VISIBILITY_CACHE_ENTRIES) {
			const oldest = local.branchVisibilities.keys().next().value;
			if (oldest !== void 0) local.branchVisibilities.delete(oldest);
		}
		local.branchVisibilities.set(branchScope, computed);
		return computed;
	}
	combinedSource(local, global) {
		if (this.combinedCache?.localRevision === local.revision && this.combinedCache.globalRevision === global.revision) return this.combinedCache;
		const indexed = [...global.indexed.filter((item) => item.entry.target === "user"), ...local.indexed.filter((item) => item.entry.target === "memory")];
		const file = {
			version: 1,
			entries: indexed.map((item) => item.entry)
		};
		const combined = {
			localRevision: local.revision,
			globalRevision: global.revision,
			file,
			indexed,
			revision: revision(file)
		};
		this.combinedCache = combined;
		return combined;
	}
	mutate(request, options = {}) {
		return this.mutateCommitted(request, options).then((committed) => committed.result);
	}
	mutateCommitted(request, options = {}) {
		if (request.target === "user" && this.userController !== void 0) return this.userController.mutateInternal(request, options.preserveImportance).then(({ file: globalFile, result }) => ({
			revision: this.combinedRevision(this.withLock(() => this.readSource()), globalFile),
			result
		}));
		return this.mutateInternal(request, options.preserveImportance).then(({ file, result }) => ({
			revision: this.combinedRevision(file),
			result
		}));
	}
	mutateInternal(request, preserveImportance = false) {
		const operation = this.queue.then(() => this.withLock(() => this.mutateLocked(request, preserveImportance)));
		this.queue = operation.catch(() => void 0);
		return operation;
	}
	setPinned(target, content, pinned, matchBranches) {
		if (target === "user" && this.userController !== void 0) return this.userController.setPinned(target, content, pinned, matchBranches).then((globalSnapshot) => {
			const local = this.withLock(() => this.readSource());
			return this.snapshotUnlocked(this.combineFiles(local, {
				version: 1,
				entries: globalSnapshot.entries
			}));
		});
		const operation = this.queue.then(() => this.withLock(() => {
			const file = this.readSource();
			const selection = selectedBranches(target, matchBranches);
			const matches = file.entries.filter((entry) => entry.target === target && entry.content === content && matchesSelectedBranches(entry, selection));
			if (matches.length !== 1) throw new Error("Pin requires one exact current entry; reload and retry");
			const entry = matches[0];
			file.entries[file.entries.indexOf(entry)] = parseEntry({
				...entry,
				pinned,
				updated_at: this.now().toISOString()
			});
			if (pinned) assertRuntimePinnedBudget(file.entries);
			this.persist(file);
			return this.snapshotUnlocked(this.userController === void 0 ? file : this.combineFiles(file, this.userController.readSource()));
		}));
		this.queue = operation.catch(() => void 0);
		return operation;
	}
	planMaintenance(request, options = {}) {
		return this.planMaintenanceCommitted(request, options).then((planned) => planned.plan);
	}
	planMaintenanceCommitted(request, options = {}) {
		if (request.target === "user" && this.userController !== void 0) return this.userController.planMaintenanceInternal(request, options.preserveImportance).then(({ file: globalFile, plan }) => ({
			revision: this.combinedRevision(this.withLock(() => this.readSource()), globalFile),
			plan
		}));
		return this.planMaintenanceInternal(request, options.preserveImportance).then(({ file, plan }) => ({
			revision: this.combinedRevision(file),
			plan
		}));
	}
	planMaintenanceInternal(request, preserveImportance = false) {
		const operation = this.queue.then(() => this.withLock(() => {
			const cached = this.readCachedSource();
			const file = cached.file;
			const prepared = prepareMutation(file.entries, request, this.now().toISOString(), preserveImportance);
			assertRuntimePinnedBudget(prepared.projectedEntries);
			const targetMetrics = cached.targets[request.target];
			const used = targetMetrics.used;
			const projected = projectedBytesForMutation(targetMetrics, prepared, request.action);
			const limit = this.limits[request.target];
			return {
				file,
				plan: {
					revision: cached.revision,
					action: request.action,
					target: request.target,
					entries: prepared.compactableEntries.map(cloneEntry),
					...prepared.pendingEntry === void 0 ? {} : { pending: {
						content: prepared.pendingEntry.content,
						importance: prepared.pendingEntry.importance,
						...prepared.pendingEntry.pinned === void 0 ? {} : { pinned: prepared.pendingEntry.pinned }
					} },
					...prepared.excludedEntry === void 0 ? {} : { excluded: cloneEntry(prepared.excludedEntry) },
					used,
					projected,
					limit,
					requiresMaintenance: prepared.changed && projected > limit,
					localArchive: true
				}
			};
		}));
		this.queue = operation.catch(() => void 0);
		return operation;
	}
	compactAndMutate(expectedRevision, request, compacted, maxCompactedBytes, options = {}) {
		return this.compactAndMutateCommitted(expectedRevision, request, compacted, maxCompactedBytes, options).then((committed) => committed.result);
	}
	compactAndMutateCommitted(expectedRevision, request, compacted, maxCompactedBytes, options = {}) {
		if (request.target === "user" && this.userController !== void 0) return this.userController.compactAndMutateInternal(expectedRevision, request, compacted, maxCompactedBytes, options).then(({ file: globalFile, result }) => ({
			revision: this.combinedRevision(this.withLock(() => this.readSource()), globalFile),
			result
		}));
		return this.compactAndMutateInternal(expectedRevision, request, compacted, maxCompactedBytes, options).then(({ file, result }) => ({
			revision: this.combinedRevision(file),
			result
		}));
	}
	compactAndMutateInternal(expectedRevision, request, compacted, maxCompactedBytes, options = {}) {
		const operation = this.queue.then(() => this.withLock(() => {
			const cached = this.readCachedSource();
			const file = cached.file;
			const beforeRevision = cached.revision;
			if (beforeRevision !== expectedRevision) throw new RuntimeMemoryConflictError();
			const now = this.now().toISOString();
			const prepared = prepareMutation(file.entries, request, now, options.preserveImportance);
			assertRuntimePinnedBudget(prepared.projectedEntries);
			const compactedByteBudget = maxCompactedBytes ?? this.limits[request.target];
			if (!Number.isInteger(compactedByteBudget) || compactedByteBudget < 0 || compactedByteBudget > this.limits[request.target]) throw new Error("compaction byte budget is invalid");
			if (!prepared.changed) return {
				file,
				result: this.resultFromMetrics(request.target, cached.targets[request.target], prepared.fields)
			};
			const replacements = compactionCandidates(compacted, prepared.compactableEntries, request.target, now);
			const byKey = /* @__PURE__ */ new Map();
			const replacementKeysByContent = /* @__PURE__ */ new Map();
			for (const candidate of replacements) {
				byKey.set(candidate.key, candidate.entry);
				let keys = replacementKeysByContent.get(candidate.entry.content);
				if (keys === void 0) {
					keys = [];
					replacementKeysByContent.set(candidate.entry.content, keys);
				}
				keys.push(candidate.key);
			}
			for (const pinned of prepared.compactableEntries) if (pinned.pinned === true && byKey.get(runtimeEntryKey(pinned))?.pinned !== true) throw new Error("Compaction omitted a pinned entry; no data was changed");
			const survivingKeys = new Set(prepared.compactableEntries.map(runtimeEntryKey));
			const conflicts = (entry) => {
				const candidateKeys = replacementKeysByContent.get(entry.content);
				if (candidateKeys === void 0) return false;
				const key = runtimeEntryKey(entry);
				return candidateKeys.some((candidateKey) => candidateKey === key || !survivingKeys.has(candidateKey));
			};
			if (prepared.pendingEntry !== void 0 && conflicts(prepared.pendingEntry)) throw new Error("compacted runtime memory duplicates the pending mutation");
			if (prepared.excludedEntry !== void 0 && conflicts(prepared.excludedEntry)) throw new Error("compacted runtime memory reintroduces the replaced or removed entry");
			const { fitted, usedBytes: fittedBytes, targetCount: fittedCount } = packCompactionCandidates(replacements, request.target, compactedByteBudget);
			const targetEntries = [...fitted.map((item) => item.entry), ...prepared.pendingEntry === void 0 ? [] : [prepared.pendingEntry]];
			const entries = [...file.entries.filter((entry) => entry.target !== request.target), ...targetEntries];
			const pendingBytes = prepared.pendingEntry !== void 0 && prepared.pendingEntry.target === request.target ? prepared.pendingEntryBytes ?? Buffer.byteLength(prepared.pendingEntry.content, "utf8") : void 0;
			const used = pendingBytes === void 0 ? fittedBytes : fittedBytes + pendingBytes + (fittedCount === 0 ? 0 : RUNTIME_ENTRY_DELIMITER_BYTES);
			const limit = this.limits[request.target];
			if (used > limit) throw new RuntimeMemoryCapacityError(request.target, cached.targets[request.target].used, used, limit);
			const next = {
				version: 1,
				entries
			};
			const kept = new Set(fitted.map((item) => item.key));
			const archived = options.archive === "local" && request.target === "memory" ? prepared.compactableEntries.filter((entry) => !kept.has(runtimeEntryKey(entry))) : void 0;
			if (archived !== void 0 && archived.length > 0) this.archiveLocally(archived, beforeRevision, now);
			const persisted = this.persist(next);
			return {
				file: next,
				result: {
					...this.resultFromMetrics(request.target, persisted.targets[request.target], prepared.fields),
					...archived === void 0 ? {} : { archived: {
						entries: archived.length,
						path: this.archivePath
					} }
				}
			};
		}));
		this.queue = operation.catch(() => void 0);
		return operation;
	}
	combineFiles(local, global) {
		return {
			version: 1,
			entries: [...global.entries.filter((entry) => entry.target === "user"), ...local.entries.filter((entry) => entry.target === "memory")]
		};
	}
	combinedRevision(local, globalOverride) {
		if (this.userController === void 0) return this.sourceCache?.file === local ? this.sourceCache.revision : revision(local);
		if (globalOverride === void 0) {
			const localCached = this.sourceCache?.file === local ? this.sourceCache : void 0;
			const globalCached = this.userController.withLock(() => this.userController.readCachedSource());
			if (localCached !== void 0) return this.combinedSource(localCached, globalCached).revision;
			return revision(this.combineFiles(local, globalCached.file));
		}
		const localCached = this.sourceCache?.file === local ? this.sourceCache : void 0;
		const globalCached = this.userController.sourceCache?.file === globalOverride ? this.userController.sourceCache : void 0;
		if (localCached !== void 0 && globalCached !== void 0) return this.combinedSource(localCached, globalCached).revision;
		return revision(this.combineFiles(local, globalOverride));
	}
	archiveLocally(entries, fromRevision, archivedAt) {
		const directory = join(this.directory, RUNTIME_ARCHIVE_DIRECTORY);
		mkdirSync(directory, {
			recursive: true,
			mode: 448
		});
		const stat = lstatSync(directory);
		if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`Runtime Memory archive is not a directory: ${directory}`);
		for (const path of [this.archiveSourcePath, this.archivePath]) {
			let file;
			try {
				file = lstatSync(path);
			} catch {
				continue;
			}
			if (!file.isFile()) throw new Error(`Runtime Memory archive file is not a regular file: ${path}`);
		}
		appendWithoutLinks(this.archiveSourcePath, entries.map((entry) => `${JSON.stringify({
			archivedAt,
			fromRevision,
			...entry
		})}\n`).join(""));
		const header = existsSync(this.archivePath) ? "" : "# MEMORY.md archive\n\nEntries that left MEMORY.md at its limit while no Memory Space could take them, oldest first.\n";
		appendWithoutLinks(this.archivePath, `${header}\n## ${archivedAt}\n\n${entries.map((entry) => entry.content).join(RUNTIME_ENTRY_DELIMITER)}\n`);
	}
	initialize() {
		mkdirSync(this.directory, {
			recursive: true,
			mode: 448
		});
		this.withLock(() => {
			const file = this.readSource();
			this.persist(file);
		});
	}
	mutateLocked(request, preserveImportance = false) {
		const cached = this.readCachedSource();
		const file = cached.file;
		const prepared = prepareMutation(file.entries, request, this.now().toISOString(), preserveImportance);
		assertRuntimePinnedBudget(prepared.projectedEntries);
		const targetMetrics = cached.targets[request.target];
		if (!prepared.changed) return {
			file,
			result: this.resultFromMetrics(request.target, targetMetrics, prepared.fields)
		};
		const used = projectedBytesForMutation(targetMetrics, prepared, request.action);
		const limit = this.limits[request.target];
		if (used > limit) throw new RuntimeMemoryCapacityError(request.target, targetMetrics.used, used, limit);
		const next = {
			version: 1,
			entries: prepared.projectedEntries
		};
		const persisted = this.persist(next);
		return {
			file: persisted.file,
			result: this.resultFromMetrics(request.target, persisted.targets[request.target], prepared.fields)
		};
	}
	resultFromMetrics(target, metrics, fields) {
		return {
			success: true,
			message: fields.message,
			target,
			entryCount: metrics.entryCount,
			usage: {
				used: metrics.used,
				limit: this.limits[target]
			},
			...fields.added === void 0 ? {} : { added: fields.added },
			...fields.replaced === void 0 ? {} : { replaced: fields.replaced },
			...fields.removed === void 0 ? {} : { removed: fields.removed }
		};
	}
	targetViewFromMetrics(metrics, target) {
		return {
			target,
			entryCount: metrics.entryCount,
			used: metrics.used,
			limit: this.limits[target],
			markdownPath: target === "memory" ? this.memoryPath : this.userPath,
			pinned: { ...metrics.pinned }
		};
	}
	snapshotFromCached(cached) {
		return {
			directory: this.directory,
			sourcePath: this.sourcePath,
			revision: cached.revision,
			generatedAt: this.now().toISOString(),
			entries: cached.file.entries.map(cloneEntry),
			targets: {
				memory: this.targetViewFromMetrics(cached.targets.memory, "memory"),
				user: this.targetViewFromMetrics(cached.targets.user, "user")
			}
		};
	}
	targetView(entries, target) {
		return {
			target,
			entryCount: entries.filter((entry) => entry.target === target).length,
			used: runtimeBytes(entries, target),
			limit: this.limits[target],
			markdownPath: target === "memory" ? this.memoryPath : this.userPath,
			pinned: {
				count: entries.filter((entry) => entry.target === target && entry.pinned === true).length,
				characters: runtimePinnedProjection(entries, target).length,
				limit: RUNTIME_PINNED_PROJECTION_LIMIT
			}
		};
	}
	snapshotUnlocked(file) {
		const entries = file.entries.map(cloneEntry);
		return {
			directory: this.directory,
			sourcePath: this.sourcePath,
			revision: revision(file),
			generatedAt: this.now().toISOString(),
			entries,
			targets: {
				memory: this.targetView(entries, "memory"),
				user: this.targetView(entries, "user")
			}
		};
	}
	readCachedSource() {
		const identity = regularFileIdentity(this.sourcePath);
		if (identity !== void 0 && this.sourceCache?.identity === identity) return this.sourceCache;
		this.sourceCache = void 0;
		const file = this.parseSourceFromDisk();
		const after = regularFileIdentity(this.sourcePath);
		const built = buildCachedSource(after ?? "", file);
		if (after !== void 0 && after === identity) this.sourceCache = built;
		return built;
	}
	readSource() {
		return {
			version: 1,
			entries: this.readCachedSource().file.entries.map(cloneEntry)
		};
	}
	parseSourceFromDisk() {
		if (!existsSync(this.sourcePath)) return {
			version: 1,
			entries: []
		};
		let parsed;
		try {
			parsed = JSON.parse(readFileSync(this.sourcePath, "utf8"));
		} catch (error) {
			throw new Error(`runtime memories.json is unreadable: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.entries)) throw new Error(`runtime memories.json must use version 1`);
		const entries = parsed.entries.map(parseEntry);
		if (entries.some((entry) => entry === void 0)) throw new Error("runtime memories.json contains an invalid entry");
		return {
			version: 1,
			entries: collapseDuplicateEntries(entries)
		};
	}
	persist(file) {
		this.sourceCache = void 0;
		mkdirSync(this.directory, {
			recursive: true,
			mode: 448
		});
		const built = buildCachedSource("", file);
		const nonce = `${process.pid}.${randomUUID()}`;
		const writes = [
			...this.userController === void 0 ? [[this.localUserPath, built.userProjection]] : [],
			[this.memoryPath, built.memoryProjection],
			[this.sourcePath, `${JSON.stringify(built.file, null, 2)}\n`]
		];
		const temporaries = writes.map(([path]) => join(this.directory, `.${basename(path)}.${nonce}.tmp`));
		try {
			writes.forEach(([, content], index) => writeFileSync(temporaries[index], content, {
				encoding: "utf8",
				mode: 384
			}));
			writes.forEach(([path], index) => renameSync(temporaries[index], path));
		} finally {
			for (const temporary of temporaries) rmSync(temporary, { force: true });
		}
		const sourceIdentity = regularFileIdentity(this.sourcePath);
		if (sourceIdentity !== void 0 && sourceIdentity !== "missing") {
			built.identity = sourceIdentity;
			const memoryIdentity = regularFileIdentity(this.memoryPath);
			if (memoryIdentity !== void 0 && memoryIdentity !== "missing") built.memoryProjectionIdentity = memoryIdentity;
			if (this.userController === void 0) {
				const userIdentity = regularFileIdentity(this.localUserPath);
				if (userIdentity !== void 0 && userIdentity !== "missing") built.userProjectionIdentity = userIdentity;
			}
			this.sourceCache = built;
		}
		return built;
	}
	repairProjections(cached) {
		const targets = this.userController === void 0 ? [[
			this.localUserPath,
			cached.userProjection,
			"user"
		], [
			this.memoryPath,
			cached.memoryProjection,
			"memory"
		]] : [[
			this.memoryPath,
			cached.memoryProjection,
			"memory"
		]];
		for (const [path, expected, kind] of targets) {
			const existingIdentity = regularFileIdentity(path);
			const verifiedIdentity = kind === "memory" ? cached.memoryProjectionIdentity : cached.userProjectionIdentity;
			if (existingIdentity !== void 0 && existingIdentity !== "missing" && existingIdentity === verifiedIdentity) continue;
			let current;
			try {
				current = readFileSync(path, "utf8");
			} catch {
				current = void 0;
			}
			if (current !== expected) {
				const temporary = join(this.directory, `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
				try {
					writeFileSync(temporary, expected, {
						encoding: "utf8",
						mode: 384
					});
					renameSync(temporary, path);
				} finally {
					rmSync(temporary, { force: true });
				}
			}
			const nextIdentity = regularFileIdentity(path);
			const storedIdentity = nextIdentity !== void 0 && nextIdentity !== "missing" ? nextIdentity : void 0;
			if (kind === "memory") cached.memoryProjectionIdentity = storedIdentity;
			else cached.userProjectionIdentity = storedIdentity;
		}
	}
	withLock(callback) {
		const started = Date.now();
		let descriptor;
		while (descriptor === void 0) try {
			descriptor = openSync(this.lockPath, "wx", 384);
		} catch (error) {
			if ((isRecord(error) && typeof error.code === "string" ? error.code : void 0) !== "EEXIST") throw error;
			try {
				if (Date.now() - statSync(this.lockPath).mtimeMs > 3e4) {
					rmSync(this.lockPath, { force: true });
					continue;
				}
			} catch {
				continue;
			}
			if (Date.now() - started >= LOCK_TIMEOUT_MS) throw new Error("timed out waiting for the runtime memory controller lock");
			sleepSync(LOCK_RETRY_MS);
		}
		try {
			return callback();
		} finally {
			closeSync(descriptor);
			rmSync(this.lockPath, { force: true });
		}
	}
};
//#endregion
//#region src/source.ts
const ACTIONS = /* @__PURE__ */ new Set([
	"add",
	"replace",
	"remove"
]);
const TARGETS = /* @__PURE__ */ new Set(["memory", "user"]);
const IMPORTANCE = /* @__PURE__ */ new Set([
	"critical",
	"normal",
	"low"
]);
const MAX_PROJECTION_DIGEST_CACHE = 32;
function runtimeMutation(value, management = false) {
	const input = memoryInputRecord(value, "Runtime Memory mutation");
	const action = memoryInputText(input.action, "action", 20);
	const target = memoryInputText(input.target, "target", 20);
	if (!ACTIONS.has(action)) throw new Error(`unsupported Runtime Memory action: ${action}`);
	if (!TARGETS.has(target)) throw new Error(`unsupported Runtime Memory target: ${target}`);
	const importance = memoryInputText(input.importance, "importance", 20, false);
	if (importance !== void 0 && !IMPORTANCE.has(importance)) throw new Error(`unsupported Runtime Memory importance: ${importance}`);
	const content = memoryInputText(input.content, "content", 1e5, false);
	const oldText = memoryInputText(input.oldText ?? input.old_text, "oldText", 1e5, false);
	return {
		action,
		target,
		...content === void 0 ? {} : { content },
		...oldText === void 0 ? {} : { oldText },
		...importance === void 0 ? {} : { importance },
		...management && input.matchBranches !== void 0 ? { matchBranches: normalizeRuntimeBranches(input.matchBranches, "matchBranches") } : {},
		...input.branches === void 0 ? {} : { branches: memoryInputStringArray(input.branches, "branches", 100) ?? [] }
	};
}
function createRuntimeMemorySource(config = {}) {
	const configured = Object.freeze({ ...config });
	return defineMemorySource({
		manifest: {
			apiVersion: COMPOSABLE_MEMORY_API_VERSION,
			kind: "source",
			typeId: "runtime",
			packageName: "dsh-mnemon-source-runtime",
			role: "working-context",
			capabilities: [
				"status",
				"project",
				"search",
				"write"
			],
			consistency: "exact-snapshot",
			routes: [{
				id: "search",
				description: "Read Runtime entries from this View, including deferred low-priority details and their metadata. Match literal query text, optionally filter target; use an empty query and offset to browse. Other branches and Sources are excluded.",
				capability: "search",
				inputSchema: {
					type: "object",
					additionalProperties: false,
					properties: {
						query: { type: "string" },
						target: {
							type: "string",
							enum: ["user", "memory"]
						},
						limit: {
							type: "integer",
							minimum: 1,
							maximum: 50
						},
						offset: {
							type: "integer",
							minimum: 0
						}
					}
				},
				maxCalls: 4,
				maxResults: 50,
				maxCharacters: 16e3
			}],
			actions: [{
				id: "mutate",
				description: "Add, replace, or remove an entry in Runtime Memory.",
				capability: "write",
				inputSchema: {
					type: "object",
					required: ["action", "target"],
					additionalProperties: false,
					properties: {
						action: {
							type: "string",
							enum: [
								"add",
								"replace",
								"remove"
							],
							description: "add (requires content), replace (requires oldText and content), or remove (requires oldText)."
						},
						target: {
							type: "string",
							enum: ["memory", "user"]
						},
						content: {
							type: "string",
							description: "Required for action=add and action=replace. Compact non-empty entry text to store."
						},
						oldText: {
							type: "string",
							description: "Required for action=replace and action=remove. Full content of the existing entry, or a unique substring, excluding the generated metadata line. A unique full-content match takes precedence within the selected target."
						},
						importance: {
							type: "string",
							enum: [
								"critical",
								"normal",
								"low"
							]
						},
						branches: { type: "array" }
					}
				}
			}],
			management: {
				label: "Runtime Memory",
				description: "Exact, bounded working context and user profile projection."
			}
		},
		create(context) {
			const effective = runtimeSourceConfig({
				...context.configuration,
				...configured
			}, context.sourceInstanceKey);
			const controller = new RuntimeMemoryController({ effectiveDataDir: () => effective.dataDir }, void 0, {
				memory: effective.memoryLimitBytes,
				user: effective.userLimitBytes
			}, { effectiveDataDir: () => effective.userDataDir });
			const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
			const searchable = effective.deferLowPriority || effective.bm25Recall;
			const entryDigest = (entry) => digest([
				entry.target,
				entry.content,
				entry.importance,
				entry.branches ?? [],
				...entry.pinned === true ? [true] : []
			]);
			const digestCache = /* @__PURE__ */ new Map();
			const projectionDigests = (branch, current) => {
				const key = `${current.revision}\0${branch ?? ""}`;
				const cached = digestCache.get(key);
				if (cached !== void 0 && cached.snapshot.branchVisibility === current.branchVisibility) return cached;
				const snapshot = {
					version: 1,
					scope: digest([
						effective.dataDir,
						effective.userDataDir,
						branch ?? null,
						...effective.deferLowPriority ? [true] : []
					]),
					branchVisibility: current.branchVisibility,
					entries: current.entries.map(entryDigest).sort()
				};
				const computed = {
					snapshot,
					...effective.bm25Recall ? {
						bm25Scope: digest([
							snapshot.scope,
							current.branchVisibility,
							"bm25"
						]),
						bm25Entries: current.entries.filter((entry) => entry.target === "user" || entry.pinned === true).map(entryDigest).sort()
					} : {}
				};
				if (digestCache.size >= MAX_PROJECTION_DIGEST_CACHE) {
					const oldest = digestCache.keys().next().value;
					if (oldest !== void 0) digestCache.delete(oldest);
				}
				digestCache.set(key, computed);
				return computed;
			};
			const projection = (workspaceId) => {
				const branch = resolveGitBranch(workspaceId);
				const current = controller.contextProjection(branch, effective.deferLowPriority, effective.bm25Recall);
				const digests = projectionDigests(branch, current);
				return {
					...current,
					snapshot: {
						...digests.snapshot,
						entries: [...digests.snapshot.entries]
					},
					bm25Scope: digests.bm25Scope,
					bm25Entries: digests.bm25Entries === void 0 ? void 0 : [...digests.bm25Entries]
				};
			};
			const prepared = /* @__PURE__ */ new WeakMap();
			return {
				facts(request) {
					if (request.scenario.startsWith("management.")) return {
						sourceInstanceKey: context.sourceInstanceKey,
						sourceTypeId: "runtime",
						role: "working-context",
						availability: "ready",
						revision: controller.snapshot().revision,
						capabilities: [
							"status",
							"project",
							"write"
						],
						routeIds: [],
						actionIds: ["mutate"]
					};
					const current = projection(request.scope.workspaceId);
					prepared.set(request.scope, current);
					return {
						sourceInstanceKey: context.sourceInstanceKey,
						sourceTypeId: "runtime",
						role: "working-context",
						availability: "ready",
						revision: current.revision,
						...current.minimumCharacters === 0 ? {} : { hints: { minimumProjectionCharacters: current.minimumCharacters } },
						capabilities: searchable ? [
							"status",
							"project",
							"search",
							"write"
						] : [
							"status",
							"project",
							"write"
						],
						routeIds: searchable ? ["search"] : [],
						actionIds: ["mutate"]
					};
				},
				project(request) {
					if (!request.includeProjection && !searchable) return { fragments: [] };
					const current = prepared.get(request.scope) ?? projection(request.scope.workspaceId);
					prepared.delete(request.scope);
					if (current.revision !== request.expectedRevision) throw new Error("Runtime projection revision changed during composition");
					if (request.includeProjection && current.minimumCharacters > request.maxCharacters) throw new Error(`Pinned Runtime entries need ${current.minimumCharacters} projection characters, but the View grants ${request.maxCharacters}. Unpin entries or increase the View budget; pinned entries were not truncated.`);
					return {
						...searchable ? { readGrant: {
							id: `${context.sourceInstanceKey}/grant/${current.revision}`,
							sourceInstanceKey: context.sourceInstanceKey,
							schema: "dsh-mnemon.runtime/v1",
							revision: current.revision,
							consistency: "exact-snapshot",
							value: {
								entries: [...current.entries, ...current.deferredEntries],
								...request.includeProjection && current.bm25 !== void 0 ? { bm25: {
									scope: current.bm25Scope,
									text: truncateMemoryText(current.bm25.text, request.maxCharacters),
									entries: current.bm25Entries,
									complete: current.bm25.text.length <= request.maxCharacters
								} } : {}
							}
						} } : {},
						fragments: request.includeProjection ? [{
							id: `${context.sourceInstanceKey}/projection`,
							sourceInstanceKey: context.sourceInstanceKey,
							mode: request.mode,
							text: truncateMemoryText(current.text, request.maxCharacters),
							revision: current.revision,
							provenance: {
								sourceTypeId: "runtime",
								...current.text.length <= request.maxCharacters ? { snapshot: current.snapshot } : {}
							}
						}] : [],
						presentation: {
							visibleItems: current.entries.length,
							totalItems: current.totalEntries,
							items: current.entries.slice(0, 24).map((entry, index) => ({
								id: `${entry.target}:${entry.created_at}:${index}`,
								title: truncateMemoryText(entry.content, 160)
							}))
						}
					};
				},
				query(request) {
					if (!searchable || request.grant.schema !== "dsh-mnemon.runtime/v1") throw new Error("Runtime search requires a scoped ReadGrant");
					request.signal?.throwIfAborted();
					const input = memoryInputRecord(request.input, "Runtime search");
					const query = (memoryInputText(input.query, "query", 2e3, false) ?? "").trim().toLowerCase();
					const target = memoryInputText(input.target, "target", 20, false);
					const matches = memoryInputRecord(request.grant.value, "Runtime ReadGrant").entries.filter((entry) => (target === void 0 || entry.target === target) && entry.content.toLowerCase().includes(query));
					const offset = typeof input.offset === "number" ? Math.max(0, Math.floor(input.offset)) : 0;
					const limit = Math.min(request.route.maxResults ?? 50, typeof input.limit === "number" ? Math.max(1, Math.min(50, Math.floor(input.limit))) : 10);
					let remaining = request.route.maxCharacters ?? 16e3;
					let shortened = false;
					const items = [];
					for (const entry of matches.slice(offset, offset + limit)) {
						if (remaining <= 0) break;
						const content = truncateMemoryText(entry.content, remaining);
						remaining -= content.length;
						shortened ||= content !== entry.content;
						const { content: _content, ...metadata } = entry;
						items.push({
							id: digest([
								entry.target,
								entry.content,
								entry.branches ?? []
							]),
							text: content,
							revision: request.grant.revision,
							provenance: metadata
						});
					}
					const nextOffset = offset + items.length;
					return {
						id: `evidence:${randomUUID()}`,
						viewId: request.view.id,
						routeId: request.route.id,
						sourceInstanceKey: context.sourceInstanceKey,
						observedAt: (/* @__PURE__ */ new Date()).toISOString(),
						items,
						truncated: shortened || nextOffset < matches.length,
						metadata: {
							total: matches.length,
							offset,
							...nextOffset < matches.length ? { nextOffset } : {}
						}
					};
				},
				async manage(request) {
					const input = request.input === null ? {} : memoryInputRecord(request.input, "Runtime Memory management");
					if (request.mode === "read") {
						if (request.operation === "snapshot") {
							const snapshot = controller.snapshot();
							return {
								revision: snapshot.revision,
								value: snapshot
							};
						}
						if (request.operation === "maintenance-plan") {
							if (typeof projectionSDK.reserveMemoryProjection !== "function" && controller.snapshot().entries.some((entry) => entry.pinned === true)) throw new Error("Pinned Runtime maintenance requires a newer dsh-mnemon Host; update the Host before retrying.");
							const planned = await controller.planMaintenanceCommitted(runtimeMutation(request.input, true), { preserveImportance: input.preserveImportance === true });
							return {
								revision: planned.revision,
								value: planned.plan
							};
						}
						throw new Error("unsupported Runtime management read operation: " + request.operation);
					}
					if (!request.confirmed) throw new Error("Runtime management mutation requires explicit confirmation");
					if (request.operation === "mutate") {
						const committed = await controller.mutateCommitted(runtimeMutation(request.input, true), { preserveImportance: input.preserveImportance === true });
						return {
							revision: committed.revision,
							value: committed.result
						};
					}
					if (request.operation === "pin") {
						if (input.pinned === true && typeof projectionSDK.reserveMemoryProjection !== "function") throw new Error("Pinned Runtime requires a newer dsh-mnemon Host; update the Host and official Strategies together.");
						const target = memoryInputText(input.target, "target", 20);
						if (!TARGETS.has(target) || typeof input.pinned !== "boolean") throw new Error("Pin requires a valid target and boolean pinned state");
						const matchBranches = input.matchBranches === void 0 ? void 0 : normalizeRuntimeBranches(input.matchBranches, "matchBranches");
						const snapshot = await controller.setPinned(target, memoryInputText(input.content, "content", 1e5), input.pinned, matchBranches);
						return {
							revision: snapshot.revision,
							value: snapshot
						};
					}
					if (request.operation === "compact-and-mutate") {
						if (!Array.isArray(input.compacted)) throw new Error("compacted must be an array");
						const compacted = input.compacted.map((value) => {
							const entry = memoryInputRecord(value, "compacted entry");
							const importance = memoryInputText(entry.importance, "importance", 20);
							if (!IMPORTANCE.has(importance)) throw new Error("invalid compacted importance");
							if (entry.pinned !== void 0 && typeof entry.pinned !== "boolean") throw new Error("invalid compacted pin state");
							return {
								content: memoryInputText(entry.content, "content", 1e5),
								importance,
								...entry.pinned === void 0 ? {} : { pinned: entry.pinned },
								...entry.branches === void 0 ? {} : { branches: memoryInputStringArray(entry.branches, "branches", 100) ?? [] }
							};
						});
						if (input.archive !== void 0 && input.archive !== "local") throw new Error("archive must be \"local\" when given");
						const committed = await controller.compactAndMutateCommitted(memoryInputText(input.revision, "revision", 300), runtimeMutation(input.mutation, true), compacted, typeof input.maxBytes === "number" ? input.maxBytes : void 0, {
							...input.archive === "local" ? { archive: "local" } : {},
							preserveImportance: input.preserveImportance === true
						});
						return {
							revision: committed.revision,
							value: committed.result
						};
					}
					throw new Error("unsupported Runtime management mutation operation: " + request.operation);
				},
				async mutate(request) {
					const committed = await controller.mutateCommitted(runtimeMutation(request.input), { preserveImportance: true });
					return createMemoryMutationReceipt(request.view.id, request.offer.id, context.sourceInstanceKey, committed.revision, committed.result, "committed");
				}
			};
		}
	});
}
const RUNTIME_MEMORY_SOURCE = createRuntimeMemorySource();
//#endregion
//#region src/index.ts
const name = "dsh-mnemon-source-runtime";
const inject = ["mnemonMemory"];
const memoryPlugin = defineMemoryPlugin({
	packageName: name,
	label: {
		en: "Runtime memory",
		"zh-CN": "运行时记忆",
		ja: "ランタイムメモリ",
		es: "Memoria de ejecución",
		fr: "Mémoire d'exécution",
		de: "Laufzeitspeicher",
		ru: "Память выполнения",
		pt: "Memória de execução"
	},
	description: {
		en: "Bounded, deterministic hot memory injected directly into every eligible turn.",
		"zh-CN": "有界且确定的热记忆，在每个符合条件的回合中直接注入。",
		ja: "対象となる毎ターンに直接注入される、有界かつ決定的なホットメモリ。",
		es: "Memoria activa acotada y determinista inyectada directamente en cada turno elegible.",
		fr: "Mémoire vive bornée et déterministe injectée directement dans chaque tour éligible.",
		de: "Begrenzter, deterministischer Direktspeicher, der direkt in jede geeignete Runde eingefügt wird.",
		ru: "Ограниченная детерминированная горячая память, напрямую подставляемая в каждый подходящий ход.",
		pt: "Memória ativa limitada e determinística, injetada diretamente em cada turno elegível."
	},
	roles: ["source"],
	provides: [{ id: "source" }, { id: "source.working-context" }]
});
function apply(ctx, config = {}) {
	installMemory(ctx, {
		plugin: memoryPlugin,
		sources: [createRuntimeMemorySource(config)]
	}, { effectiveDigest: memoryConfigurationDigest(config) });
}
//#endregion
export { Config, RUNTIME_MEMORY_SOURCE, apply, createRuntimeMemorySource, inject, memoryPlugin, name };
