//#region src/contracts.ts
const DOCUMENTS_VERSION = 1;
const DOCUMENTS_ACTIVE_LIMIT_BYTES = 10485760;
const DOCUMENTS_DIRECTORY = "documents";
const DOCUMENTS_INDEX_FILE = "index.json";
const DOCUMENTS_LOCK_FILE = ".index.lock";
const DOCUMENTS_LOCK_STALE_MS = 3e4;
const DOCUMENT_FILENAME_PATTERN = /^[a-zA-Z0-9._-]+\.md$/u;
function isObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function parseDocumentIndex(value) {
	const index = isObject(value) ? value : void 0;
	if (index?.version !== 1 || !Array.isArray(index.documents)) throw new Error("Documents index.json is invalid");
	const ids = /* @__PURE__ */ new Set();
	return {
		version: 1,
		documents: index.documents.map((raw) => {
			const item = isObject(raw) ? raw : void 0;
			if (typeof item?.id !== "string" || item.id.trim() === "" || ids.has(item.id)) throw new Error("Documents index contains an invalid or duplicate id");
			if (typeof item.title !== "string" || typeof item.description !== "string" || item.status !== "active" && item.status !== "archived") throw new Error("Documents index contains an invalid record");
			if (typeof item.filename !== "string" || !DOCUMENT_FILENAME_PATTERN.test(item.filename)) throw new Error("Documents index contains an unsafe filename");
			if (typeof item.createdAt !== "string" || typeof item.updatedAt !== "string" || typeof item.lastAccessedAt !== "string" || !Number.isSafeInteger(item.revision) || typeof item.contentHash !== "string" || !Number.isSafeInteger(item.sizeBytes)) throw new Error("Documents index contains invalid metadata");
			if (!Array.isArray(item.sourcePaths) || !Array.isArray(item.sessionIds) || !Array.isArray(item.memoryBodyIds)) throw new Error("Documents index contains invalid lists");
			ids.add(item.id);
			return {
				id: item.id,
				title: item.title,
				description: item.description,
				status: item.status,
				filename: item.filename,
				relativePath: `${DOCUMENTS_DIRECTORY}/${item.status}/${item.filename}`,
				sourcePaths: item.sourcePaths.filter((entry) => typeof entry === "string"),
				sessionIds: item.sessionIds.filter((entry) => typeof entry === "string"),
				createdAt: item.createdAt,
				updatedAt: item.updatedAt,
				lastAccessedAt: item.lastAccessedAt,
				revision: Number(item.revision),
				contentHash: item.contentHash,
				sizeBytes: Number(item.sizeBytes),
				...typeof item.archivedAt === "string" ? { archivedAt: item.archivedAt } : {},
				...typeof item.archiveSummary === "string" ? { archiveSummary: item.archiveSummary } : {},
				memoryBodyIds: item.memoryBodyIds.filter((entry) => typeof entry === "string")
			};
		})
	};
}
function summarizeDocumentIndex(value) {
	const documents = isObject(value) && Array.isArray(value.documents) ? value.documents.filter(isObject) : [];
	return {
		valid: isObject(value) && Array.isArray(value.documents),
		documents: documents.length,
		active: documents.filter((document) => document.status === "active").length,
		archived: documents.filter((document) => document.status === "archived").length
	};
}
//#endregion
export { DOCUMENTS_ACTIVE_LIMIT_BYTES, DOCUMENTS_DIRECTORY, DOCUMENTS_INDEX_FILE, DOCUMENTS_LOCK_FILE, DOCUMENTS_LOCK_STALE_MS, DOCUMENTS_VERSION, DOCUMENT_FILENAME_PATTERN, parseDocumentIndex, summarizeDocumentIndex };
