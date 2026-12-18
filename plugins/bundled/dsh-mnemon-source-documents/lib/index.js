import { DOCUMENTS_ACTIVE_LIMIT_BYTES, DOCUMENTS_DIRECTORY, DOCUMENTS_INDEX_FILE, DOCUMENTS_LOCK_FILE, DOCUMENT_FILENAME_PATTERN } from "./contracts.js";
import { createMemoryMutationReceipt, defineMemoryPlugin, defineMemorySource, installMemory, memoryConfigurationDigest, memoryInputRecord, memoryInputStringArray, memoryInputText, truncateMemoryText } from "dsh-mnemon/extension-sdk";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import z from "@deepseek-ai/schemastery";
import { createHash, randomUUID } from "node:crypto";
import { COMPOSABLE_MEMORY_API_VERSION } from "dsh-mnemon/contracts";
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
//#region src/config.ts
const Config = z.object({
	dataDir: z.string(),
	bm25Recall: z.boolean(),
	bm25IndexPush: z.boolean(),
	limitBytes: z.number().step(1).min(1).max(1073741824)
});
function documentsSourceConfig(value, instanceKey) {
	const config = Config(value);
	const dataDir = config.dataDir ?? join(homedir(), ".mnemon", "sources", encodeURIComponent(instanceKey));
	if (!isAbsolute(dataDir)) throw new Error("Documents Source dataDir must be absolute");
	return {
		dataDir,
		limitBytes: config.limitBytes ?? 10485760,
		bm25Recall: config.bm25Recall ?? false,
		bm25IndexPush: config.bm25IndexPush ?? false
	};
}
//#endregion
//#region src/search-tokens.ts
function lexicalSearchTokens(value, maximum = 64) {
	const normalized = value.normalize("NFKC").toLocaleLowerCase();
	const tokens = [];
	for (const segment of normalized.split(/(\p{Script=Han}+)/gu)) {
		if (/^\p{Script=Han}+$/u.test(segment)) {
			const characters = [...segment];
			if (characters.length <= 2) tokens.push(segment);
			else for (let index = 0; index < characters.length - 1; index += 1) tokens.push(`${characters[index]}${characters[index + 1]}`);
			continue;
		}
		tokens.push(...(segment.match(/[\p{L}\p{N}_-]+/gu) ?? []).filter((token) => token.length >= 2));
	}
	return [...new Set(tokens)].slice(0, maximum);
}
function lexicalRequiredMatchCount(tokens) {
	if (tokens.length === 0) return 0;
	if (tokens.length < 4) return 1;
	return Math.max(2, Math.ceil(tokens.length / 4));
}
//#endregion
//#region src/controller.ts
const MAX_DOCUMENT_BYTES = 2097152;
const LOCK_TIMEOUT_MS = 5e3;
const LOCK_RETRY_MS = 20;
const MAX_EXCERPT_CACHE_ENTRIES = 2048;
const INDEX_EXCERPT_READ_BYTES = 16384;
const LEGACY_MANAGED_PREFIX = [".mnemon", DOCUMENTS_DIRECTORY].join("/");
var DocumentCapacityError = class extends Error {
	projected;
	limit;
	candidates;
	code = "document-capacity";
	constructor(projected, limit, candidates) {
		super(`Would exceed active document capacity: ${projected} bytes (limit ${limit}). Archive the least-recently-used active document before retrying.`);
		this.projected = projected;
		this.limit = limit;
		this.candidates = candidates;
		this.name = "DocumentCapacityError";
	}
};
var DocumentConflictError = class extends Error {
	code = "revision-conflict";
	constructor() {
		super("document index or content changed; reload before retrying");
		this.name = "DocumentConflictError";
	}
};
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function normalizeLine(value, field, maximum, required) {
	const normalized = value?.trim().replace(/\s+/gu, " ") ?? "";
	if (required && normalized === "") throw new Error(`${field} is required`);
	if (normalized.length > maximum) throw new Error(`${field} is too long (max ${maximum} characters)`);
	return normalized;
}
function normalizeContent(value, required) {
	if (value === void 0 && !required) return void 0;
	const normalized = value?.replace(/\0/gu, "").trim() ?? "";
	if (normalized === "") throw new Error("document content is required");
	const size = Buffer.byteLength(normalized, "utf8");
	if (size > MAX_DOCUMENT_BYTES) throw new Error(`document content is too large (${size} bytes; max ${MAX_DOCUMENT_BYTES})`);
	return normalized;
}
function unique(values, maximum) {
	return [...new Set(values.map((value) => value.trim()).filter(Boolean))].slice(0, maximum);
}
function hash(value) {
	return createHash("sha256").update(value).digest("hex");
}
function indexRevision(index, scope = "management") {
	const documents = index.documents.map((record) => {
		const normalized = parseRecord(record);
		if (scope === "management") return normalized;
		const { lastAccessedAt: _access, ...projected } = normalized;
		return projected;
	});
	return hash(JSON.stringify({
		version: index.version,
		documents
	}));
}
function copyIndex(index) {
	return {
		version: index.version,
		documents: index.documents.map((record) => ({
			...record,
			sourcePaths: [...record.sourcePaths],
			sessionIds: [...record.sessionIds],
			memoryBodyIds: [...record.memoryBodyIds]
		}))
	};
}
function slug(title) {
	return title.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "").slice(0, 48) || "document";
}
function yamlString(value) {
	return JSON.stringify(value);
}
function renderDocument(record, content) {
	const sources = record.sourcePaths.length === 0 ? "  []" : record.sourcePaths.map((path) => `  - ${yamlString(path)}`).join("\n");
	const sessions = record.sessionIds.length === 0 ? "  []" : record.sessionIds.map((id) => `  - ${yamlString(id)}`).join("\n");
	const bodies = record.memoryBodyIds.length === 0 ? "  []" : record.memoryBodyIds.map((id) => `  - ${yamlString(id)}`).join("\n");
	return `---
id: ${yamlString(record.id)}
title: ${yamlString(record.title)}
description: ${yamlString(record.description)}
status: ${yamlString(record.status)}
created_at: ${yamlString(record.createdAt)}
updated_at: ${yamlString(record.updatedAt)}
content_hash: ${yamlString(record.contentHash)}
source_paths:
${sources}
session_ids:
${sessions}
memory_body_ids:
${bodies}
---

${content.trim()}\n`;
}
function documentBody(markdown) {
	if (!markdown.startsWith("---\n")) return markdown.trim();
	const end = markdown.indexOf("\n---\n", 4);
	return end < 0 ? markdown.trim() : markdown.slice(end + 5).trim();
}
function excerpt(content, maximum = 220) {
	const normalized = content.replace(/[#>*_`\[\]]/gu, "").replace(/\s+/gu, " ").trim();
	return normalized.length <= maximum ? normalized : `${normalized.slice(0, maximum - 1)}…`;
}
function diskIdentity(stat) {
	return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.mode}`;
}
function needsIndexExcerpt(record) {
	return record.status === "active" && record.description.trim() === "";
}
function readIndexExcerpt(path, identity) {
	const descriptor = openSync(path, "r");
	try {
		if (diskIdentity(fstatSync(descriptor, { bigint: true })) !== identity) return "";
		const buffer = Buffer.allocUnsafe(INDEX_EXCERPT_READ_BYTES);
		const bytes = readSync(descriptor, buffer, 0, buffer.length, 0);
		const prefix = new TextDecoder().decode(buffer.subarray(0, bytes), { stream: bytes === buffer.length }).replace(/\r\n/gu, "\n");
		if (prefix.startsWith("---\n") && !prefix.includes("\n---\n", 4)) return "";
		return excerpt(documentBody(prefix));
	} finally {
		closeSync(descriptor);
	}
}
function sleepSync(milliseconds) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}
function parseRecord(value) {
	if (!isRecord(value) || typeof value.id !== "string" || typeof value.title !== "string" || typeof value.description !== "string") return void 0;
	if (value.status !== "active" && value.status !== "archived" || typeof value.filename !== "string" || typeof value.relativePath !== "string") return void 0;
	if (typeof value.createdAt !== "string" || typeof value.updatedAt !== "string" || typeof value.lastAccessedAt !== "string") return void 0;
	if (typeof value.revision !== "number" || typeof value.contentHash !== "string" || typeof value.sizeBytes !== "number") return void 0;
	if (!Array.isArray(value.sourcePaths) || !Array.isArray(value.sessionIds) || !Array.isArray(value.memoryBodyIds)) return void 0;
	return {
		id: value.id,
		title: value.title,
		description: value.description,
		status: value.status,
		filename: value.filename,
		relativePath: value.relativePath,
		sourcePaths: value.sourcePaths.filter((entry) => typeof entry === "string"),
		sessionIds: value.sessionIds.filter((entry) => typeof entry === "string"),
		createdAt: value.createdAt,
		updatedAt: value.updatedAt,
		lastAccessedAt: value.lastAccessedAt,
		revision: value.revision,
		contentHash: value.contentHash,
		sizeBytes: value.sizeBytes,
		...typeof value.archivedAt === "string" ? { archivedAt: value.archivedAt } : {},
		...typeof value.archiveSummary === "string" ? { archiveSummary: value.archiveSummary } : {},
		memoryBodyIds: value.memoryBodyIds.filter((entry) => typeof entry === "string")
	};
}
function codedError(code, message) {
	return Object.assign(new Error(message), { code });
}
function workspaceIdentity(root) {
	try {
		const stat = statSync(root, { bigint: true });
		return stat.isDirectory() ? `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` : void 0;
	} catch (error) {
		const code = error.code;
		if (code === "ENOENT" || code === "ENOTDIR") return void 0;
		throw error;
	}
}
var DocumentController = class {
	limitBytes;
	now;
	workspaceRoot;
	storageRoot;
	directory;
	activeDirectory;
	archivedDirectory;
	indexPath;
	lockPath;
	managedRelativePrefix;
	managedRoot;
	queue = Promise.resolve();
	excerpts = /* @__PURE__ */ new Map();
	indexExcerpts = /* @__PURE__ */ new Map();
	searchDocuments = /* @__PURE__ */ new Map();
	recordMeta = /* @__PURE__ */ new Map();
	indexCache;
	indexRevisions = /* @__PURE__ */ new WeakMap();
	constructor(workspaceRoot, limitBytes = DOCUMENTS_ACTIVE_LIMIT_BYTES, now = () => /* @__PURE__ */ new Date(), storageRoot) {
		this.limitBytes = limitBytes;
		this.now = now;
		this.workspaceRoot = resolve(workspaceRoot);
		if (workspaceIdentity(this.workspaceRoot) === void 0) throw codedError("workspace-unavailable", `document workspace is unavailable: ${this.workspaceRoot}`);
		if (!Number.isSafeInteger(limitBytes) || limitBytes < 1) throw new Error("active document limit must be a positive integer");
		this.storageRoot = storageRoot === void 0 ? join(this.workspaceRoot, ".mnemon") : resolve(storageRoot);
		this.managedRelativePrefix = storageRoot === void 0 ? LEGACY_MANAGED_PREFIX : DOCUMENTS_DIRECTORY;
		this.directory = join(this.storageRoot, DOCUMENTS_DIRECTORY);
		this.managedRoot = `${resolve(this.directory)}${sep}`;
		this.activeDirectory = join(this.directory, "active");
		this.archivedDirectory = join(this.directory, "archived");
		this.indexPath = join(this.directory, DOCUMENTS_INDEX_FILE);
		this.lockPath = join(this.directory, DOCUMENTS_LOCK_FILE);
		this.initialize();
	}
	snapshot() {
		return this.withLock(() => this.snapshotUnlocked(this.readIndex()));
	}
	catalog(includeIndexExcerpts = false) {
		return this.withLock(() => {
			const index = this.readIndex();
			const snapshot = this.snapshotUnlocked(index, includeIndexExcerpts ? "index" : false);
			const projectionRevision = this.indexCache?.projectionRevision ?? indexRevision(index, "projection");
			if (this.indexCache) this.indexCache.projectionRevision = projectionRevision;
			return {
				...snapshot,
				projectionRevision
			};
		});
	}
	revision() {
		return this.withLock(() => this.revisionOf(this.readIndex()));
	}
	get(id) {
		return this.withLock(() => this.view(this.requireDocument(this.readIndex(), id)));
	}
	capacityPlan(request) {
		return this.withLock(() => {
			const index = this.readIndex();
			const active = index.documents.filter((record) => record.status === "active");
			const used = active.reduce((sum, record) => sum + record.sizeBytes, 0);
			let projected;
			let excludeId;
			if (request.action === "create") {
				const now = this.now().toISOString();
				const title = normalizeLine(request.title, "document title", 160, true);
				const content = normalizeContent(request.content, true);
				const id = crypto.randomUUID();
				const record = {
					id,
					title,
					description: normalizeLine(request.description, "document description", 600, false),
					status: "active",
					filename: `${slug(title)}-${id.slice(0, 8)}.md`,
					relativePath: "",
					sourcePaths: this.normalizeSourcePaths(request.sourcePaths ?? []),
					sessionIds: unique(request.sessionIds ?? [], 20),
					createdAt: now,
					updatedAt: now,
					lastAccessedAt: now,
					revision: 1,
					contentHash: hash(content),
					sizeBytes: 0,
					memoryBodyIds: []
				};
				projected = used + Buffer.byteLength(renderDocument(record, content), "utf8");
			} else if (request.action === "delete") {
				const current = this.requireDocument(index, request.id);
				return {
					projected: used - (current.status === "active" ? current.sizeBytes : 0),
					limit: this.limitBytes,
					fits: true,
					candidates: []
				};
			} else {
				const current = this.requireDocument(index, request.id);
				if (current.status !== "active") throw new Error("archived documents are immutable; create a new active revision instead");
				const content = normalizeContent(request.content, false) ?? this.readBody(current);
				const updated = {
					...current,
					title: request.title === void 0 ? current.title : normalizeLine(request.title, "document title", 160, true),
					description: request.description === void 0 ? current.description : normalizeLine(request.description, "document description", 600, false),
					sourcePaths: request.sourcePaths === void 0 ? current.sourcePaths : this.normalizeSourcePaths(request.sourcePaths),
					sessionIds: request.sessionIds === void 0 ? current.sessionIds : unique([...current.sessionIds, ...request.sessionIds], 20),
					contentHash: hash(content),
					revision: current.revision + 1
				};
				projected = used - current.sizeBytes + Buffer.byteLength(renderDocument(updated, content), "utf8");
				excludeId = current.id;
			}
			const candidates = active.filter((record) => record.id !== excludeId).sort((left, right) => Date.parse(left.lastAccessedAt) - Date.parse(right.lastAccessedAt) || Date.parse(left.updatedAt) - Date.parse(right.updatedAt));
			return {
				projected,
				limit: this.limitBytes,
				fits: projected <= this.limitBytes,
				candidates
			};
		});
	}
	search(query, options = {}) {
		const operation = this.queue.then(() => this.withLock(() => {
			const index = this.readIndex();
			const normalized = query.trim().normalize("NFKC").toLocaleLowerCase();
			const tokens = normalized === "" ? [] : lexicalSearchTokens(normalized);
			const requiredTokenMatches = lexicalRequiredMatchCount(tokens);
			const includeArchived = options.includeArchived === true;
			const limit = Math.max(1, Math.min(50, Math.trunc(options.limit ?? 20)));
			const allowedIds = options.allowedIds === void 0 ? void 0 : new Set(options.allowedIds);
			const candidates = [];
			for (const record of index.documents) {
				if (allowedIds !== void 0 && !allowedIds.has(record.id)) continue;
				if (!includeArchived && record.status !== "active") continue;
				const body = this.searchEntry(record);
				if (body === void 0) continue;
				const meta = this.metaFor(record);
				const title = meta.normalizedTitle;
				const description = meta.normalizedDescription;
				const content = body.normalizedContent;
				let score = normalized === "" ? 1 : title.includes(normalized) ? 12 : description.includes(normalized) ? 7 : content.includes(normalized) ? 4 : 0;
				let tokenMatches = 0;
				for (const token of tokens) {
					const titleMatch = title.includes(token);
					const descriptionMatch = description.includes(token);
					const contentMatch = content.includes(token);
					if (titleMatch || descriptionMatch || contentMatch) tokenMatches += 1;
					score += titleMatch ? 4 : descriptionMatch ? 2 : contentMatch ? 1 : 0;
				}
				if (normalized !== "" && (score <= 0 || tokenMatches < requiredTokenMatches)) continue;
				candidates.push({
					record,
					body,
					score,
					updatedAtMs: meta.updatedAtMs
				});
			}
			candidates.sort((left, right) => right.score - left.score || right.updatedAtMs - left.updatedAtMs);
			const ranked = candidates.slice(0, limit).map(({ record, body, score }) => ({
				...record,
				content: body.content,
				fileRevision: body.fileRevision,
				score,
				excerpt: body.excerpt
			}));
			if (ranked.length > 0) {
				const accessedAt = this.now().toISOString();
				const ids = new Set(ranked.map((result) => result.id));
				let changed = false;
				index.documents = index.documents.map((record) => {
					if (!ids.has(record.id) || record.lastAccessedAt === accessedAt) return record;
					changed = true;
					return {
						...record,
						lastAccessedAt: accessedAt
					};
				});
				if (changed) this.persistIndex(index);
			}
			return {
				query: query.trim(),
				includeArchived,
				total: ranked.length,
				generatedAt: this.now().toISOString(),
				results: ranked
			};
		}));
		this.queue = operation.catch(() => void 0);
		return operation;
	}
	mutate(request, expectedRevision) {
		const operation = this.queue.then(() => this.withLock(() => this.mutateLocked(request, expectedRevision)));
		this.queue = operation.catch(() => void 0);
		return operation;
	}
	deleteDocument(id, expectedRevision, fileRevision) {
		return this.mutate({
			action: "delete",
			id,
			fileRevision
		}, expectedRevision);
	}
	archive(id, expectedRevision, details) {
		const operation = this.queue.then(() => this.withLock(() => {
			const index = this.readIndex();
			const current = this.requireDocument(index, id);
			if (current.status !== "active") throw new Error("only active documents can be archived");
			if (current.revision !== expectedRevision) throw new DocumentConflictError();
			const source = this.pathFor(current);
			const now = this.now().toISOString();
			const updated = {
				...current,
				status: "archived",
				relativePath: this.relativeManagedPath("archived", current.filename),
				updatedAt: now,
				lastAccessedAt: now,
				revision: current.revision + 1,
				archivedAt: now,
				archiveSummary: normalizeLine(details.summary, "archive summary", 1e3, true),
				memoryBodyIds: unique(details.memoryBodyIds, 20)
			};
			const content = this.readBody(current);
			const rendered = renderDocument(updated, content);
			updated.sizeBytes = Buffer.byteLength(rendered, "utf8");
			const destination = this.pathFor(updated);
			this.atomicWrite(destination, rendered);
			try {
				index.documents = index.documents.map((record) => record.id === id ? updated : record);
				this.persistIndex(index);
			} catch (error) {
				rmSync(destination, { force: true });
				throw error;
			}
			rmSync(source, { force: true });
			this.excerpts.delete(source);
			this.searchDocuments.delete(source);
			return {
				success: true,
				action: "archived",
				document: {
					...updated,
					content,
					fileRevision: hash(rendered)
				},
				snapshot: this.snapshotUnlocked(index)
			};
		}));
		this.queue = operation.catch(() => void 0);
		return operation;
	}
	mutateLocked(request, expectedRevision) {
		const index = this.readIndex();
		if (expectedRevision !== void 0 && this.revisionOf(index) !== expectedRevision) throw new DocumentConflictError();
		if (request.action === "delete") {
			if (expectedRevision === void 0 || expectedRevision === "") throw new Error("Documents deletion requires an index revision");
			const current = this.requireDocument(index, request.id);
			const path = this.pathFor(current);
			const root = realpathSync(this.storageRoot);
			if (!DOCUMENT_FILENAME_PATTERN.test(current.filename) || path !== join(this.directory, current.status, current.filename) || index.documents.some((record) => record !== current && this.pathFor(record) === path) || realpathSync(dirname(path)) !== join(root, "documents", current.status)) throw new Error("document index contains an unsafe managed path");
			if (!lstatSync(path).isFile()) throw new Error("Documents deletion requires a regular managed file");
			const original = readFileSync(path);
			if (typeof request.fileRevision !== "string" || request.fileRevision === "") throw new Error("Documents deletion requires the current file revision");
			const fileRevision = hash(original);
			if (fileRevision !== request.fileRevision) throw new DocumentConflictError();
			unlinkSync(path);
			index.documents = index.documents.filter((record) => record.id !== current.id);
			try {
				this.persistIndex(index);
			} catch (error) {
				this.atomicWrite(path, original);
				throw error;
			}
			this.excerpts.delete(path);
			this.searchDocuments.delete(path);
			this.recordMeta.delete(current.id);
			return {
				success: true,
				action: "deleted",
				document: {
					...current,
					content: documentBody(original.toString("utf8")),
					fileRevision
				},
				snapshot: this.snapshotUnlocked(index)
			};
		}
		const now = this.now().toISOString();
		if (request.action === "create") {
			const title = normalizeLine(request.title, "document title", 160, true);
			const description = normalizeLine(request.description, "document description", 600, false);
			const content = normalizeContent(request.content, true);
			const id = crypto.randomUUID();
			const filename = `${slug(title)}-${id.slice(0, 8)}.md`;
			const record = {
				id,
				title,
				description,
				status: "active",
				filename,
				relativePath: this.relativeManagedPath("active", filename),
				sourcePaths: this.normalizeSourcePaths(request.sourcePaths ?? []),
				sessionIds: unique(request.sessionIds ?? [], 20),
				createdAt: now,
				updatedAt: now,
				lastAccessedAt: now,
				revision: 1,
				contentHash: hash(content),
				sizeBytes: 0,
				memoryBodyIds: []
			};
			const rendered = renderDocument(record, content);
			record.sizeBytes = Buffer.byteLength(rendered, "utf8");
			this.assertCapacity(index, record.sizeBytes);
			this.persistDocument(record, rendered);
			index.documents.push(record);
			this.persistIndex(index);
			return {
				success: true,
				action: "created",
				document: {
					...record,
					content,
					fileRevision: hash(rendered)
				},
				snapshot: this.snapshotUnlocked(index)
			};
		}
		const current = this.requireDocument(index, request.id);
		if (current.status !== "active") throw new Error("archived documents are immutable; create a new active revision instead");
		const content = normalizeContent(request.content, false) ?? this.readBody(current);
		const updated = {
			...current,
			title: request.title === void 0 ? current.title : normalizeLine(request.title, "document title", 160, true),
			description: request.description === void 0 ? current.description : normalizeLine(request.description, "document description", 600, false),
			sourcePaths: request.sourcePaths === void 0 ? current.sourcePaths : this.normalizeSourcePaths(request.sourcePaths),
			sessionIds: request.sessionIds === void 0 ? current.sessionIds : unique([...current.sessionIds, ...request.sessionIds], 20),
			updatedAt: now,
			lastAccessedAt: now,
			revision: current.revision + 1,
			contentHash: hash(content)
		};
		const rendered = renderDocument(updated, content);
		updated.sizeBytes = Buffer.byteLength(rendered, "utf8");
		this.assertCapacity(index, updated.sizeBytes - current.sizeBytes, current.id);
		this.persistDocument(updated, rendered);
		index.documents = index.documents.map((record) => record.id === current.id ? updated : record);
		this.persistIndex(index);
		return {
			success: true,
			action: "updated",
			document: {
				...updated,
				content,
				fileRevision: hash(rendered)
			},
			snapshot: this.snapshotUnlocked(index)
		};
	}
	initialize() {
		mkdirSync(this.activeDirectory, { recursive: true });
		mkdirSync(this.archivedDirectory, { recursive: true });
		if (!existsSync(this.indexPath)) this.atomicWrite(this.indexPath, `${JSON.stringify({
			version: 1,
			documents: []
		}, null, 2)}\n`);
		this.readIndex();
	}
	readIndex() {
		const identity = diskIdentity(statSync(this.indexPath, { bigint: true }));
		if (this.indexCache?.identity === identity) {
			const index = copyIndex(this.indexCache.index);
			this.indexRevisions.set(index, this.indexCache.revision);
			return index;
		}
		this.indexCache = void 0;
		const raw = JSON.parse(readFileSync(this.indexPath, "utf8"));
		if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.documents)) throw codedError("invalid-index", `invalid document index: ${this.indexPath}`);
		const documents = raw.documents.map(parseRecord);
		if (documents.some((record) => record === void 0)) throw codedError("invalid-index", `invalid document record in ${this.indexPath}`);
		const index = {
			version: 1,
			documents
		};
		const revision = indexRevision(index);
		this.indexRevisions.set(index, revision);
		try {
			if (diskIdentity(statSync(this.indexPath, { bigint: true })) === identity) this.indexCache = {
				identity,
				index: copyIndex(index),
				revision
			};
		} catch {}
		return index;
	}
	revisionOf(index) {
		return this.indexRevisions.get(index) ?? indexRevision(index);
	}
	snapshotUnlocked(index, includeExcerpts = true) {
		const cache = includeExcerpts === "index" ? this.indexExcerpts : this.excerpts;
		const excerptRecords = includeExcerpts === "index" ? index.documents.filter(needsIndexExcerpt) : index.documents;
		const cachedPaths = includeExcerpts === false ? void 0 : excerptRecords.slice(0, MAX_EXCERPT_CACHE_ENTRIES).map((record) => this.pathFor(record));
		const eligiblePaths = cachedPaths === void 0 ? void 0 : new Set(cachedPaths);
		if (eligiblePaths !== void 0) {
			for (const path of cache.keys()) if (!eligiblePaths.has(path)) cache.delete(path);
		}
		const documents = index.documents.map((record, position) => {
			const path = (includeExcerpts === true ? cachedPaths?.[position] : void 0) ?? this.pathFor(record);
			const indexExcerpt = includeExcerpts === "index" && needsIndexExcerpt(record);
			let stat;
			try {
				stat = indexExcerpt ? lstatSync(path, { bigint: true }) : statSync(path, { bigint: true });
			} catch {
				cache.delete(path);
				return {
					...record,
					healthy: false,
					excerpt: ""
				};
			}
			const sample = includeExcerpts === true || indexExcerpt && stat.isFile();
			return {
				...record,
				healthy: true,
				excerpt: sample ? this.bodyExcerpt(record, path, stat, eligiblePaths.has(path), indexExcerpt) : ""
			};
		});
		const active = documents.filter((record) => record.status === "active");
		return {
			workspaceRoot: this.workspaceRoot,
			directory: this.directory,
			indexPath: this.indexPath,
			generatedAt: this.now().toISOString(),
			revision: this.revisionOf(index),
			limitBytes: this.limitBytes,
			activeBytes: active.reduce((sum, record) => sum + record.sizeBytes, 0),
			activeCount: active.length,
			archivedCount: documents.length - active.length,
			total: documents.length,
			documents
		};
	}
	bodyExcerpt(record, path, stat, cacheable, indexExcerpt) {
		const identity = diskIdentity(stat);
		const cache = indexExcerpt ? this.indexExcerpts : this.excerpts;
		const cached = cacheable ? cache.get(path) : void 0;
		if (cached?.identity === identity) return cached.value;
		cache.delete(path);
		let value;
		try {
			value = indexExcerpt ? readIndexExcerpt(path, identity) : excerpt(this.readBody(record));
		} catch (error) {
			if (indexExcerpt) return "";
			throw error;
		}
		if (!cacheable) return value;
		try {
			if (diskIdentity(statSync(path, { bigint: true })) === identity) cache.set(path, {
				identity,
				value
			});
		} catch {}
		return value;
	}
	requireDocument(index, rawId) {
		const id = rawId.trim();
		const record = index.documents.find((document) => document.id === id);
		if (record === void 0) throw new Error(`document not found: ${id}`);
		return record;
	}
	assertCapacity(index, delta, excludeId) {
		const active = index.documents.filter((record) => record.status === "active");
		const projected = active.reduce((sum, record) => sum + record.sizeBytes, 0) + delta;
		if (projected <= this.limitBytes) return;
		const candidates = active.filter((record) => record.id !== excludeId).sort((left, right) => Date.parse(left.lastAccessedAt) - Date.parse(right.lastAccessedAt) || Date.parse(left.updatedAt) - Date.parse(right.updatedAt));
		throw new DocumentCapacityError(projected, this.limitBytes, candidates);
	}
	normalizeSourcePaths(paths) {
		return unique(paths, 50).map((value) => {
			const absolute = resolve(this.workspaceRoot, value);
			const workspaceRelative = relative(this.workspaceRoot, absolute);
			if (workspaceRelative === ".." || workspaceRelative.startsWith(`..${sep}`) || isAbsolute(workspaceRelative)) throw new Error(`source path must stay inside the workspace: ${value}`);
			if (absolute === this.directory || absolute.startsWith(`${this.directory}${sep}`)) throw new Error("managed document paths cannot be used as source paths");
			return workspaceRelative.split(sep).join("/") || ".";
		});
	}
	relativeManagedPath(status, filename) {
		return [
			this.managedRelativePrefix,
			status,
			basename(filename)
		].join("/");
	}
	metaFor(record) {
		const cached = this.recordMeta.get(record.id);
		if (cached !== void 0 && cached.title === record.title && cached.description === record.description && cached.updatedAt === record.updatedAt) return cached;
		const computed = {
			title: record.title,
			description: record.description,
			updatedAt: record.updatedAt,
			normalizedTitle: record.title.normalize("NFKC").toLocaleLowerCase(),
			normalizedDescription: record.description.normalize("NFKC").toLocaleLowerCase(),
			updatedAtMs: Date.parse(record.updatedAt)
		};
		if (!this.recordMeta.has(record.id) && this.recordMeta.size >= MAX_EXCERPT_CACHE_ENTRIES) {
			const oldest = this.recordMeta.keys().next().value;
			if (oldest !== void 0) this.recordMeta.delete(oldest);
		}
		this.recordMeta.set(record.id, computed);
		return computed;
	}
	searchEntry(record) {
		const path = this.pathFor(record);
		let stat;
		try {
			stat = statSync(path, { bigint: true });
		} catch (error) {
			if (error.code === "ENOENT") {
				this.excerpts.delete(path);
				this.searchDocuments.delete(path);
				return;
			}
			throw error;
		}
		if (!stat.isFile()) {
			this.searchDocuments.delete(path);
			const view = this.view(record);
			return {
				identity: "",
				content: view.content,
				normalizedContent: view.content.normalize("NFKC").toLocaleLowerCase(),
				excerpt: excerpt(view.content),
				fileRevision: view.fileRevision
			};
		}
		const identity = diskIdentity(stat);
		const cached = this.searchDocuments.get(path);
		if (cached?.identity === identity) {
			this.searchDocuments.delete(path);
			this.searchDocuments.set(path, cached);
			return cached;
		}
		this.searchDocuments.delete(path);
		let raw;
		try {
			raw = readFileSync(path);
		} catch (error) {
			if (error.code === "ENOENT") {
				this.excerpts.delete(path);
				return;
			}
			throw error;
		}
		const content = this.readBody(record, raw);
		const loaded = {
			identity,
			content,
			normalizedContent: content.normalize("NFKC").toLocaleLowerCase(),
			excerpt: excerpt(content),
			fileRevision: hash(raw)
		};
		try {
			if (diskIdentity(statSync(path, { bigint: true })) === identity) {
				if (this.searchDocuments.size >= MAX_EXCERPT_CACHE_ENTRIES) {
					const oldest = this.searchDocuments.keys().next().value;
					if (oldest !== void 0) this.searchDocuments.delete(oldest);
				}
				this.searchDocuments.set(path, loaded);
			}
		} catch {}
		return loaded;
	}
	pathFor(record) {
		const relativePath = record.relativePath === LEGACY_MANAGED_PREFIX || record.relativePath.startsWith(`${LEGACY_MANAGED_PREFIX}/`) ? record.relativePath.slice(8) : record.relativePath;
		const path = resolve(this.storageRoot, relativePath);
		if (!path.startsWith(this.managedRoot)) throw new Error("document index contains an unsafe managed path");
		return path;
	}
	readBody(record, raw = readFileSync(this.pathFor(record))) {
		return documentBody(raw.toString("utf8"));
	}
	view(record) {
		const raw = readFileSync(this.pathFor(record));
		return {
			...record,
			content: this.readBody(record, raw),
			fileRevision: hash(raw)
		};
	}
	persistDocument(record, rendered) {
		this.atomicWrite(this.pathFor(record), rendered);
	}
	persistIndex(index) {
		this.indexCache = void 0;
		this.indexRevisions.delete(index);
		this.atomicWrite(this.indexPath, `${JSON.stringify(index, null, 2)}\n`);
		const revision = indexRevision(index);
		this.indexRevisions.set(index, revision);
		try {
			const identity = diskIdentity(statSync(this.indexPath, { bigint: true }));
			this.indexCache = {
				identity,
				index: copyIndex(index),
				revision
			};
		} catch {}
	}
	atomicWrite(path, content) {
		const temporary = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
		try {
			if (typeof content === "string") writeFileSync(temporary, content, {
				encoding: "utf8",
				mode: 384
			});
			else writeFileSync(temporary, content, { mode: 384 });
			renameSync(temporary, path);
		} finally {
			rmSync(temporary, { force: true });
		}
	}
	withLock(callback) {
		const deadline = Date.now() + LOCK_TIMEOUT_MS;
		let descriptor;
		while (descriptor === void 0) try {
			descriptor = openSync(this.lockPath, "wx", 384);
		} catch (error) {
			if (error.code !== "EEXIST") throw error;
			try {
				if (Date.now() - statSync(this.lockPath).mtimeMs > 3e4) rmSync(this.lockPath, { force: true });
			} catch {}
			if (Date.now() >= deadline) throw codedError("lock-timeout", `timed out waiting for document lock: ${this.lockPath}`);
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
var DocumentManager = class {
	limitBytes;
	now;
	storageRoot;
	controllers = /* @__PURE__ */ new Map();
	constructor(limitBytes = DOCUMENTS_ACTIVE_LIMIT_BYTES, now = () => /* @__PURE__ */ new Date(), storageRoot) {
		this.limitBytes = limitBytes;
		this.now = now;
		this.storageRoot = storageRoot;
	}
	forWorkspace(workspaceRoot) {
		const controller = this.findWorkspace(workspaceRoot);
		if (controller === void 0) throw codedError("workspace-unavailable", `document workspace is unavailable: ${resolve(workspaceRoot)}`);
		return controller;
	}
	findWorkspace(workspaceRoot) {
		const root = resolve(workspaceRoot);
		const storageRoot = this.storageRoot?.();
		const key = storageRoot === void 0 ? root : `${resolve(storageRoot)}\0${root}`;
		const identity = workspaceIdentity(root);
		if (identity === void 0) {
			this.controllers.delete(key);
			return;
		}
		const cached = this.controllers.get(key);
		if (cached?.identity === identity) return cached.controller;
		const controller = new DocumentController(root, this.limitBytes, this.now, storageRoot);
		this.controllers.set(key, {
			identity,
			controller
		});
		return controller;
	}
};
//#endregion
//#region src/evidence.ts
function documentEvidence(content, query, maximum) {
	if (maximum <= 0) return "";
	if (content.length <= maximum) return content;
	const normalized = content.toLocaleLowerCase();
	const matched = [query.trim(), ...query.match(/[\p{L}\p{N}_-]+/gu) ?? []].map((term) => term.toLocaleLowerCase()).filter(Boolean).sort((left, right) => right.length - left.length).map((term) => normalized.indexOf(term)).find((index) => index >= 0) ?? 0;
	const projectedStart = Math.max(0, Math.min(content.length - maximum, matched - 400));
	const prefix = projectedStart === 0 ? "" : "[earlier content omitted]\n";
	const suffix = projectedStart + maximum >= content.length ? "" : "\n[later content omitted]";
	if (maximum <= prefix.length + suffix.length) return truncateMemoryText(content.slice(matched), maximum);
	const bodyLength = maximum - prefix.length - suffix.length;
	let start = suffix === "" ? content.length - bodyLength : projectedStart;
	if (/[\uDC00-\uDFFF]/u.test(content[start])) start++;
	let end = Math.min(content.length, start + bodyLength);
	if (/[\uD800-\uDBFF]/u.test(content[end - 1])) end--;
	return `${prefix}${content.slice(start, end)}${suffix}`;
}
//#endregion
//#region src/source.ts
function workspace(scope) {
	const value = scope.workspaceId;
	return value === void 0 || value.trim() === "" ? void 0 : value;
}
function grantIds(grant, includeArchived = false) {
	const value = memoryInputRecord(grant.value, "Documents ReadGrant");
	return [...memoryInputStringArray(value.documentIds, "documentIds", 1e4) ?? [], ...includeArchived ? memoryInputStringArray(value.archivedDocumentIds, "archivedDocumentIds", 1e4) ?? [] : []];
}
const CREATE_PROPERTIES = {
	title: { type: "string" },
	description: { type: "string" },
	content: { type: "string" },
	sourcePaths: { type: "array" },
	sessionIds: { type: "array" }
};
function documentCreation(value) {
	const input = memoryInputRecord(value, "Documents create");
	for (const key of Object.keys(input)) if (!Object.hasOwn(CREATE_PROPERTIES, key)) throw new Error("unsupported Documents create field: " + key);
	return documentMutation({
		...input,
		action: "create"
	});
}
function documentMutation(value, allowedIds) {
	const input = memoryInputRecord(value, "Documents mutation");
	const action = memoryInputText(input.action, "action", 20);
	let mutation;
	if (action === "create") {
		const description = memoryInputText(input.description, "description", 600, false);
		mutation = {
			action,
			title: memoryInputText(input.title, "title", 160),
			content: memoryInputText(input.content, "content", 1e6),
			...description === void 0 ? {} : { description },
			...input.sourcePaths === void 0 ? {} : { sourcePaths: memoryInputStringArray(input.sourcePaths, "sourcePaths") ?? [] },
			...input.sessionIds === void 0 ? {} : { sessionIds: memoryInputStringArray(input.sessionIds, "sessionIds", 20) ?? [] }
		};
	} else if (action === "update") {
		const id = memoryInputText(input.id, "id", 300);
		if (allowedIds !== void 0 && !allowedIds.has(id)) throw new Error("Documents update target is outside this View ReadGrant");
		const title = memoryInputText(input.title, "title", 160, false);
		const description = memoryInputText(input.description, "description", 600, false);
		const content = memoryInputText(input.content, "content", 1e6, false);
		mutation = {
			action,
			id,
			...title === void 0 ? {} : { title },
			...description === void 0 ? {} : { description },
			...content === void 0 ? {} : { content },
			...input.sourcePaths === void 0 ? {} : { sourcePaths: memoryInputStringArray(input.sourcePaths, "sourcePaths") ?? [] },
			...input.sessionIds === void 0 ? {} : { sessionIds: memoryInputStringArray(input.sessionIds, "sessionIds", 20) ?? [] }
		};
	} else if (action === "delete") {
		const id = memoryInputText(input.id, "id", 300);
		if (allowedIds !== void 0 && !allowedIds.has(id)) throw new Error("Documents delete target is outside this View ReadGrant");
		mutation = {
			action,
			id,
			...input.fileRevision === void 0 ? {} : { fileRevision: memoryInputText(input.fileRevision, "fileRevision", 100) }
		};
	} else throw new Error(`unsupported Documents action: ${action}`);
	return mutation;
}
function createDocumentsMemorySource(config = {}) {
	const configured = Object.freeze({ ...config });
	return defineMemorySource({
		manifest: {
			apiVersion: COMPOSABLE_MEMORY_API_VERSION,
			kind: "source",
			typeId: "documents",
			packageName: "dsh-mnemon-source-documents",
			role: "narrative",
			capabilities: [
				"status",
				"project",
				"search",
				"read",
				"write"
			],
			consistency: "namespace-pinned-live-read",
			routes: [{
				id: "search",
				description: "Search only the project Documents pinned into this View.",
				capability: "search",
				inputSchema: {
					type: "object",
					required: ["query"],
					additionalProperties: false,
					properties: {
						query: { type: "string" },
						limit: { type: "integer" },
						includeArchived: { type: "boolean" }
					}
				},
				maxCalls: 4,
				maxResults: 20,
				maxCharacters: 16e3
			}],
			actions: [{
				id: "manage",
				description: "Create a project Document, update one pinned into this View or created in this execution, or permanently delete a pinned active/archived managed copy after explicit user confirmation. Delete requires confirmed: true, expectedRevision from the latest Documents search metadata.indexRevision, and fileRevision from the target item provenance (or management document read). It does not archive or change project originals.",
				capability: "write",
				inputSchema: {
					type: "object",
					required: ["action"],
					additionalProperties: false,
					properties: {
						action: {
							type: "string",
							enum: [
								"create",
								"update",
								"delete"
							]
						},
						id: { type: "string" },
						...CREATE_PROPERTIES,
						confirmed: { type: "boolean" },
						expectedRevision: { type: "string" },
						fileRevision: { type: "string" }
					}
				}
			}, {
				id: "create",
				description: "Create one new project Document without updating or archiving existing documents. Capacity exhaustion rejects the write.",
				capability: "write",
				inputSchema: {
					type: "object",
					required: ["title", "content"],
					additionalProperties: false,
					properties: CREATE_PROPERTIES
				}
			}],
			management: {
				label: "Project Documents",
				description: "Workspace-scoped narrative memory with namespace-pinned reads."
			}
		},
		create(context) {
			const effective = documentsSourceConfig({
				...context.configuration,
				...configured
			}, context.sourceInstanceKey);
			const documents = new DocumentManager(effective.limitBytes, void 0, () => effective.dataDir);
			const snapshot = (workspaceId, indexExcerpts = false) => documents.forWorkspace(workspaceId).catalog(indexExcerpts);
			const prepared = /* @__PURE__ */ new WeakMap();
			const created = /* @__PURE__ */ new WeakMap();
			return {
				facts(request) {
					const root = workspace(request.scope);
					if (root === void 0) return {
						sourceInstanceKey: context.sourceInstanceKey,
						sourceTypeId: "documents",
						role: "narrative",
						availability: "unavailable",
						revision: "unavailable:no-workspace",
						capabilities: ["status"],
						routeIds: [],
						actionIds: [],
						hints: { reason: "no-workspace" }
					};
					const controller = documents.findWorkspace(root);
					if (controller === void 0) return {
						sourceInstanceKey: context.sourceInstanceKey,
						sourceTypeId: "documents",
						role: "narrative",
						availability: "unavailable",
						revision: "unavailable:workspace-unavailable",
						capabilities: ["status"],
						routeIds: [],
						actionIds: [],
						hints: { reason: "workspace-unavailable" }
					};
					if (request.scenario.startsWith("management.") && request.scenario !== "management.catalog") return {
						sourceInstanceKey: context.sourceInstanceKey,
						sourceTypeId: "documents",
						role: "narrative",
						availability: "ready",
						revision: controller.revision(),
						capabilities: [
							"status",
							"project",
							"search",
							"read",
							"write"
						],
						routeIds: ["search"],
						actionIds: ["manage", "create"]
					};
					const current = controller.catalog(effective.bm25IndexPush && request.scenario === "agent.root-turn");
					prepared.set(request.scope, current);
					const active = current.documents.filter((document) => document.status === "active" && document.healthy);
					return {
						sourceInstanceKey: context.sourceInstanceKey,
						sourceTypeId: "documents",
						role: "narrative",
						availability: "ready",
						revision: current.revision,
						capabilities: [
							"status",
							"project",
							"search",
							"read",
							"write"
						],
						routeIds: ["search"],
						actionIds: ["manage", "create"],
						hints: { activeCount: active.length }
					};
				},
				project(request) {
					const root = workspace(request.scope);
					if (root === void 0) return { fragments: [] };
					const indexPush = request.includeProjection && effective.bm25IndexPush;
					const current = prepared.get(request.scope) ?? snapshot(root, indexPush);
					prepared.delete(request.scope);
					if (current.revision !== request.expectedRevision) throw new Error("Documents projection revision changed during composition");
					const active = current.documents.filter((document) => document.status === "active" && document.healthy).sort((a, b) => a.id.localeCompare(b.id));
					const readGrant = {
						id: `${context.sourceInstanceKey}/grant/${current.projectionRevision}`,
						sourceInstanceKey: context.sourceInstanceKey,
						schema: "dsh-mnemon.documents/v1",
						value: {
							workspaceRoot: root,
							documentIds: active.map((document) => document.id),
							archivedDocumentIds: current.documents.filter((document) => document.status === "archived" && document.healthy).map((document) => document.id).sort(),
							...request.includeProjection && (effective.bm25Recall || indexPush) ? { bm25: {
								scope: createHash("sha256").update(JSON.stringify(indexPush ? [
									effective.dataDir,
									root,
									true
								] : [effective.dataDir, root])).digest("hex"),
								text: truncateMemoryText("Project Documents can be searched by title or topic.", request.maxCharacters),
								...indexPush ? { indexPush: true } : {},
								titles: active.map((document) => {
									const summary = indexPush ? truncateMemoryText(document.description.trim() || document.excerpt, 240) : "";
									return {
										id: document.id,
										title: document.title,
										...summary === "" ? {} : { summary }
									};
								})
							} } : {}
						},
						revision: current.projectionRevision,
						consistency: "namespace-pinned-live-read"
					};
					return {
						fragments: request.includeProjection ? [{
							id: `${context.sourceInstanceKey}/projection`,
							sourceInstanceKey: context.sourceInstanceKey,
							mode: request.mode,
							text: truncateMemoryText(`${active.length} active project Document${active.length === 1 ? "" : "s"} available through the documents/search route.`, request.maxCharacters),
							revision: current.projectionRevision,
							provenance: { sourceTypeId: "documents" }
						}] : [],
						readGrant,
						presentation: {
							visibleItems: active.length,
							totalItems: current.documents.length,
							items: active.map((document) => ({
								document,
								updatedAtMs: Date.parse(document.updatedAt)
							})).sort((left, right) => right.updatedAtMs - left.updatedAtMs || left.document.id.localeCompare(right.document.id)).slice(0, 24).map(({ document }) => ({
								id: document.id,
								title: truncateMemoryText(document.title, 160),
								...(document.description || document.excerpt).trim() === "" ? {} : { excerpt: truncateMemoryText(document.description || document.excerpt, 600) }
							}))
						}
					};
				},
				async query(request) {
					const root = workspace(request.view.scope);
					if (root === void 0) throw new Error("Documents Route requires a workspace-scoped View");
					const input = memoryInputRecord(request.input, "Documents search");
					const query = memoryInputText(input.query, "query", 2e3, false) ?? "";
					const limitValue = input.limit;
					const limit = Math.min(request.route.maxResults ?? 20, typeof limitValue === "number" && Number.isInteger(limitValue) ? Math.max(1, Math.min(20, limitValue)) : 10);
					const controller = documents.forWorkspace(root);
					const allowedIds = grantIds(request.grant, input.includeArchived === true);
					const result = await controller.search(query, {
						limit,
						allowedIds,
						includeArchived: input.includeArchived === true
					});
					let suggestions = [];
					if (result.results.length === 0 && query !== "") {
						const allowedSet = new Set(allowedIds);
						suggestions = controller.snapshot().documents.filter((document) => allowedSet.has(document.id) && (input.includeArchived === true || document.status === "active")).map((document) => ({
							document,
							updatedAtMs: Date.parse(document.updatedAt)
						})).sort((left, right) => right.updatedAtMs - left.updatedAtMs).slice(0, Math.min(3, limit)).map((item) => item.document);
					}
					let remaining = request.route.maxCharacters ?? 16e3;
					const items = [];
					let truncated = result.total > limit;
					for (const document of result.results) {
						if (remaining <= 0) {
							truncated = true;
							break;
						}
						const content = documentEvidence(document.content, query, Math.min(2600, remaining));
						remaining -= content.length;
						truncated ||= content !== document.content;
						items.push({
							id: document.id,
							text: content,
							score: document.score,
							revision: String(document.revision),
							provenance: {
								kind: "match",
								documentId: document.id,
								title: document.title,
								description: document.description,
								status: document.status,
								relativePath: document.relativePath,
								sourcePaths: document.sourcePaths.slice(0, 8),
								...document.fileRevision === void 0 ? {} : { fileRevision: document.fileRevision }
							}
						});
					}
					for (const document of suggestions) {
						if (remaining <= 0) {
							truncated = true;
							break;
						}
						const excerpt = truncateMemoryText(document.excerpt, Math.min(1e3, remaining));
						remaining -= excerpt.length;
						items.push({
							id: document.id,
							score: 0,
							text: excerpt,
							provenance: {
								kind: "suggestion",
								documentId: document.id,
								title: document.title,
								description: document.description,
								status: document.status
							}
						});
					}
					return {
						metadata: {
							query: result.query,
							includeArchived: result.includeArchived,
							total: result.total,
							indexRevision: controller.revision()
						},
						id: `evidence:${randomUUID()}`,
						viewId: request.view.id,
						routeId: request.route.id,
						sourceInstanceKey: context.sourceInstanceKey,
						observedAt: (/* @__PURE__ */ new Date()).toISOString(),
						truncated,
						items
					};
				},
				async manage(request) {
					const root = workspace(request.scope);
					if (root === void 0) throw new Error("Documents management requires a workspace");
					const controller = documents.forWorkspace(root);
					const input = request.input === null ? {} : memoryInputRecord(request.input, "Documents management");
					let value;
					if (request.mode === "read") switch (request.operation) {
						case "snapshot":
							value = controller.snapshot();
							break;
						case "document":
							value = controller.get(memoryInputText(input.id, "id", 300));
							break;
						case "capacity-plan":
							value = controller.capacityPlan(documentMutation(request.input));
							break;
						case "search":
							value = await controller.search(memoryInputText(input.query, "query", 2e3, false) ?? "", {
								includeArchived: input.includeArchived === true,
								...input.limit === void 0 ? {} : { limit: Math.min(100, Math.max(1, Number(input.limit) || 50)) }
							});
							break;
						default: throw new Error("unsupported Documents management read operation: " + request.operation);
					}
					else {
						if (request.confirmed !== true) throw new Error("Documents management mutation requires explicit confirmation");
						if (request.operation === "mutate") value = await controller.mutate(documentMutation(request.input), request.expectedRevision);
						else if (request.operation === "delete") value = await controller.deleteDocument(memoryInputText(input.id, "id", 300), memoryInputText(request.expectedRevision, "expectedRevision", 100), memoryInputText(input.fileRevision, "fileRevision", 100));
						else if (request.operation === "archive") {
							const document = controller.get(memoryInputText(input.id, "id", 300));
							const revision = input.documentRevision === void 0 ? document.revision : input.documentRevision;
							if (typeof revision !== "number" || !Number.isInteger(revision)) throw new Error("documentRevision must be an integer");
							value = await controller.archive(document.id, revision, {
								summary: memoryInputText(input.summary, "summary", 1e4, false) ?? "Archived locally by the user.",
								memoryBodyIds: memoryInputStringArray(input.memoryBodyIds, "memoryBodyIds", 100) ?? []
							});
						} else throw new Error("unsupported Documents management mutation operation: " + request.operation);
					}
					const completed = value;
					return {
						revision: completed.snapshot?.revision ?? (typeof completed.revision === "string" ? completed.revision : controller.revision()),
						value
					};
				},
				async mutate(request) {
					const root = workspace(request.view.scope);
					if (root === void 0) throw new Error("Documents Action requires a workspace-scoped View");
					const grant = request.grant;
					const input = memoryInputRecord(request.input, "Documents Action");
					const deleting = request.offer.sourceActionId === "manage" && input.action === "delete";
					if (deleting && input.confirmed !== true) throw new Error("Documents deletion requires explicit user confirmation");
					const mutation = request.offer.sourceActionId === "create" ? documentCreation(request.input) : documentMutation(request.input, new Set(deleting ? grant === void 0 ? [] : grantIds(grant, true) : [...grant === void 0 ? [] : grantIds(grant), ...created.get(request.view) ?? []]));
					const expectedRevision = deleting ? memoryInputText(input.expectedRevision, "expectedRevision", 100) : void 0;
					const result = await documents.forWorkspace(root).mutate(mutation, expectedRevision);
					if (mutation.action === "create") {
						let ids = created.get(request.view);
						if (ids === void 0) {
							ids = /* @__PURE__ */ new Set();
							created.set(request.view, ids);
						}
						ids.add(result.document.id);
					}
					return createMemoryMutationReceipt(request.view.id, request.offer.id, context.sourceInstanceKey, result.snapshot.revision, result, "committed");
				}
			};
		}
	});
}
const DOCUMENTS_MEMORY_SOURCE = createDocumentsMemorySource();
//#endregion
//#region src/index.ts
const name = "dsh-mnemon-source-documents";
const inject = ["mnemonMemory"];
const memoryPlugin = defineMemoryPlugin({
	packageName: name,
	label: {
		en: "Project Documents",
		"zh-CN": "项目档案",
		ja: "プロジェクトドキュメント",
		es: "Documentos del proyecto",
		fr: "Documents du projet",
		de: "Projektdokumente",
		ru: "Документы проекта",
		pt: "Documentos do projeto"
	},
	description: {
		en: "Versioned narrative documents searched first and read in full on demand.",
		"zh-CN": "可版本化的叙事文档，先检索，再按需阅读全文。",
		ja: "先に検索し、必要に応じて全文を読み込むバージョン管理付きドキュメント。",
		es: "Documentos narrativos versionados que se buscan primero y se leen completos bajo demanda.",
		fr: "Documents narratifs versionnés, d'abord recherchés puis lus intégralement à la demande.",
		de: "Versionierte narrative Dokumente, die zuerst durchsucht und bei Bedarf vollständig gelesen werden.",
		ru: "Версионируемые повествовательные документы: сначала поиск, затем чтение полного текста по запросу.",
		pt: "Documentos narrativos versionados, pesquisados primeiro e lidos na íntegra sob demanda."
	},
	roles: ["source"],
	provides: [{ id: "source" }, { id: "source.narrative" }]
});
function apply(ctx, config = {}) {
	installMemory(ctx, {
		plugin: memoryPlugin,
		sources: [createDocumentsMemorySource(config)]
	}, { effectiveDigest: memoryConfigurationDigest(config) });
}
//#endregion
export { Config, DOCUMENTS_MEMORY_SOURCE, apply, createDocumentsMemorySource, inject, memoryPlugin, name };
