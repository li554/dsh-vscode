//#region src/defaults.ts
const DEFAULT_RUNTIME_MEMORY_LIMIT_BYTES = 10240;
const DEFAULT_RUNTIME_USER_LIMIT_BYTES = 4096;
const MAX_RUNTIME_MEMORY_LIMIT_BYTES = 1048576;
//#endregion
//#region src/contracts.ts
const RUNTIME_MEMORY_VERSION = 1;
const RUNTIME_ENTRY_DELIMITER = "\n§\n";
const RUNTIME_PINNED_PROJECTION_LIMIT = 1536;
function runtimePinnedProjection(entries, target) {
	const pinned = entries.filter((entry) => entry.target === target && entry.pinned === true);
	if (pinned.length === 0) return "";
	return `${target === "user" ? "USER.md" : "MEMORY.md"} pinned entries:\n` + pinned.map((entry) => `[pinned; importance=${entry.importance}]\n${entry.content}`).join(RUNTIME_ENTRY_DELIMITER) + "\n";
}
function assertRuntimePinnedBudget(entries) {
	for (const target of ["user", "memory"]) {
		const characters = runtimePinnedProjection(entries, target).length;
		if (characters > 1536) throw new Error(`Pinned ${target} projection requires ${characters} characters; limit ${RUNTIME_PINNED_PROJECTION_LIMIT}. Unpin or shorten entries before retrying; no data was changed.`);
	}
}
const RUNTIME_MEMORY_LIMITS = {
	memory: DEFAULT_RUNTIME_MEMORY_LIMIT_BYTES,
	user: DEFAULT_RUNTIME_USER_LIMIT_BYTES
};
const RUNTIME_MEMORY_LIMIT_MAX_BYTES = MAX_RUNTIME_MEMORY_LIMIT_BYTES;
const RUNTIME_BRANCH_NAME_MAX = 128;
const RUNTIME_BRANCH_NAME_PATTERN = /^[A-Za-z0-9._/-]+$/u;
const RUNTIME_BRANCHES_PER_ENTRY_MAX = 16;
function isValidRuntimeBranchName(branch) {
	return branch !== "" && branch.length <= 128 && RUNTIME_BRANCH_NAME_PATTERN.test(branch) && branch !== "-" && !branch.startsWith("/") && !branch.startsWith("-") && !branch.endsWith("/") && !branch.endsWith(".") && !branch.includes("..") && !branch.includes("//") && !branch.includes("@{");
}
function parseRuntimeBranches(value) {
	if (!Array.isArray(value) || value.length > 16) return void 0;
	const branches = [];
	const seen = /* @__PURE__ */ new Set();
	for (const item of value) {
		if (typeof item !== "string" || !isValidRuntimeBranchName(item) || seen.has(item)) return void 0;
		seen.add(item);
		branches.push(item);
	}
	return branches;
}
const RUNTIME_DIRECTORY = "runtime";
const RUNTIME_MEMORIES_FILE = "memories.json";
const RUNTIME_PROJECTION_FILES = {
	user: "USER.md",
	memory: "MEMORY.md"
};
const RUNTIME_LOCK_FILE = ".memories.lock";
const RUNTIME_LOCK_STALE_MS = 3e4;
const RUNTIME_ARCHIVE_DIRECTORY = "archived";
const RUNTIME_ENTRY_MAX_BYTES = 8192;
let utf8;
function joinedContent(entries, target) {
	return entries.filter((entry) => entry.target === target).map((entry) => entry.content).join(RUNTIME_ENTRY_DELIMITER);
}
function runtimeBytes(entries, target) {
	utf8 ??= new TextEncoder();
	return utf8.encode(joinedContent(entries, target)).byteLength;
}
function runtimeProjection(entries, target) {
	const content = joinedContent(entries, target);
	return content === "" ? "" : `${content}\n`;
}
function isObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function summarizeRuntimeMemories(value) {
	const entries = isObject(value) && Array.isArray(value.entries) ? value.entries.filter(isObject) : [];
	return {
		valid: isObject(value) && Array.isArray(value.entries),
		entries: entries.length,
		user: entries.filter((entry) => entry.target === "user").length,
		memory: entries.filter((entry) => entry.target === "memory").length
	};
}
//#endregion
export { DEFAULT_RUNTIME_MEMORY_LIMIT_BYTES as C, summarizeRuntimeMemories as S, MAX_RUNTIME_MEMORY_LIMIT_BYTES as T, isValidRuntimeBranchName as _, RUNTIME_DIRECTORY as a, runtimePinnedProjection as b, RUNTIME_LOCK_FILE as c, RUNTIME_MEMORY_LIMITS as d, RUNTIME_MEMORY_LIMIT_MAX_BYTES as f, assertRuntimePinnedBudget as g, RUNTIME_PROJECTION_FILES as h, RUNTIME_BRANCH_NAME_PATTERN as i, RUNTIME_LOCK_STALE_MS as l, RUNTIME_PINNED_PROJECTION_LIMIT as m, RUNTIME_BRANCHES_PER_ENTRY_MAX as n, RUNTIME_ENTRY_DELIMITER as o, RUNTIME_MEMORY_VERSION as p, RUNTIME_BRANCH_NAME_MAX as r, RUNTIME_ENTRY_MAX_BYTES as s, RUNTIME_ARCHIVE_DIRECTORY as t, RUNTIME_MEMORIES_FILE as u, parseRuntimeBranches as v, DEFAULT_RUNTIME_USER_LIMIT_BYTES as w, runtimeProjection as x, runtimeBytes as y };
