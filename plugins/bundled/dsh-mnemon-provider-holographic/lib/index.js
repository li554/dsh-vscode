import { t as descriptor } from "./descriptor-DOiJrsiK.js";
import { MEMORY_SPACE_PROVIDER_API_VERSION, NORMALIZED_RELEVANCE_SCORE, defineMemorySpaceProvider, defineMemorySpaceProviderDefinition } from "dsh-mnemon-source-memory-spaces/provider-sdk";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
//#region src/top-scored.ts
function topScored(values, limit) {
	const count = Math.min(values.length, Math.max(0, Math.trunc(limit) || 0));
	if (count === 0) return [];
	if (values.length <= Math.max(64, count * 2) || values.some((value) => !Number.isFinite(value.score))) return values.sort((left, right) => right.score - left.score).slice(0, count);
	const compare = (left, right) => values[right].score - values[left].score || left - right;
	const heap = [];
	for (let index = 0; index < values.length; index++) if (heap.length < count) {
		let child = heap.length;
		heap.push(index);
		while (child > 0) {
			const parent = child - 1 >>> 1;
			if (compare(heap[parent], index) >= 0) break;
			heap[child] = heap[parent];
			child = parent;
		}
		heap[child] = index;
	} else if (compare(index, heap[0]) < 0) {
		let parent = 0;
		while (parent * 2 + 1 < count) {
			let child = parent * 2 + 1;
			if (child + 1 < count && compare(heap[child + 1], heap[child]) > 0) child += 1;
			if (compare(index, heap[child]) >= 0) break;
			heap[parent] = heap[child];
			parent = child;
		}
		heap[parent] = index;
	}
	return heap.sort(compare).map((index) => values[index]);
}
//#endregion
//#region src/driver.ts
const WORD = /[\p{L}\p{N}_-]+/gu;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const HAS_CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const QUOTED = /["“”'‘’]([^"“”'‘’]{2,100})["“”'‘’]/gu;
const CAPITALIZED = /\b([A-Z][\p{L}\p{N}_-]+(?:\s+[A-Z][\p{L}\p{N}_-]+)*)\b/gu;
const MAX_CACHED_HOLOGRAPHIC_STORES = 64;
function clampTrust(value) {
	return Math.min(1, Math.max(0, value));
}
function regularFileIdentity(path) {
	try {
		const stat = statSync(path, { bigint: true });
		return stat.isFile() ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.mode}` : void 0;
	} catch (error) {
		return error.code === "ENOENT" ? "missing" : void 0;
	}
}
function prepareEntityMatcher(rawEntity) {
	const entity = rawEntity.trim().toLocaleLowerCase();
	if (entity === "") return void 0;
	if (HAS_CJK.test(entity)) return {
		kind: "substring",
		value: entity
	};
	const entityWords = entity.match(WORD) ?? [];
	if (entityWords.length === 0) return {
		kind: "substring",
		value: entity
	};
	if (entityWords.length === 1 && entityWords[0] === entity) return {
		kind: "word",
		value: entity
	};
	const escaped = entity.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
	return {
		kind: "regex",
		value: entity,
		pattern: new RegExp(`(?<![\\p{L}\\p{N}_-])${escaped}(?![\\p{L}\\p{N}_-])`, "u")
	};
}
function matchesPreparedEntities(queryLower, queryWords, matchers) {
	for (const matcher of matchers) if (matcher.kind === "word") {
		if (queryWords.has(matcher.value)) return true;
	} else if (matcher.kind === "substring") {
		if (queryLower.includes(matcher.value)) return true;
	} else if (matcher.pattern.test(queryLower)) return true;
	return false;
}
function terms(value) {
	const normalized = value.toLocaleLowerCase();
	const output = new Set((normalized.match(WORD) ?? []).filter((token) => token.length > 1));
	for (const run of normalized.match(CJK) ?? []) {
		for (const character of run) output.add(character);
		for (let index = 0; index < run.length - 1; index += 1) output.add(run.slice(index, index + 2));
	}
	return output;
}
function addPosting(postings, key, factIndex) {
	let list = postings.get(key);
	if (list === void 0) {
		list = [];
		postings.set(key, list);
	}
	list.push(factIndex);
}
function appendFactToIndex(fact, factIndex, index) {
	const contentLower = fact.content.toLocaleLowerCase();
	const contentTerms = terms(fact.content);
	const searchTerms = fact.tags.length === 0 && fact.entities.length === 0 ? contentTerms : terms(`${fact.content} ${fact.tags.join(" ")} ${fact.entities.join(" ")}`);
	for (const term of searchTerms) addPosting(index.searchPostings, term, factIndex);
	for (const term of contentTerms) addPosting(index.contentPostings, term, factIndex);
	const entitiesLower = [];
	const entityMatchers = [];
	for (const rawEntity of fact.entities) {
		const lower = rawEntity.toLocaleLowerCase();
		entitiesLower.push(lower);
		addPosting(index.entityPostings, lower, factIndex);
		const matcher = prepareEntityMatcher(rawEntity);
		if (matcher !== void 0) entityMatchers.push(matcher);
	}
	index.indexedFacts.push({
		contentLower,
		searchTermCount: searchTerms.size,
		contentTermCount: contentTerms.size,
		entitiesLower,
		entityMatchers
	});
}
function buildSearchIndex(facts) {
	const index = {
		indexedFacts: [],
		searchPostings: /* @__PURE__ */ new Map(),
		contentPostings: /* @__PURE__ */ new Map(),
		entityPostings: /* @__PURE__ */ new Map()
	};
	for (let i = 0; i < facts.length; i += 1) appendFactToIndex(facts[i], i, index);
	return index;
}
function buildCachedStore(identity, facts) {
	const byContent = /* @__PURE__ */ new Map();
	const byId = /* @__PURE__ */ new Map();
	for (let i = 0; i < facts.length; i += 1) {
		const fact = facts[i];
		if (!byContent.has(fact.content)) byContent.set(fact.content, fact);
		if (!byId.has(fact.id)) byId.set(fact.id, i);
	}
	return {
		identity,
		facts,
		byContent,
		byId
	};
}
function extractEntities(content, supplied = []) {
	const values = [...supplied];
	for (const match of content.matchAll(QUOTED)) values.push(match[1]);
	for (const match of content.matchAll(CAPITALIZED)) values.push(match[1]);
	return [...new Set(values.map((value) => value.trim()).filter((value) => value.length >= 2 && value.length <= 100))].slice(0, 50);
}
function insight(fact, score) {
	return {
		id: fact.id,
		content: fact.content,
		category: fact.category,
		...fact.importance === void 0 ? {} : { importance: fact.importance },
		tags: fact.tags,
		entities: fact.entities,
		source: "external",
		createdAt: fact.createdAt,
		...score === void 0 ? {} : { score }
	};
}
var HolographicProvider = class {
	memorySpaces;
	id = "holographic";
	scoreSemantics = NORMALIZED_RELEVANCE_SCORE;
	storeCache = /* @__PURE__ */ new Map();
	constructor(memorySpaces) {
		this.memorySpaces = memorySpaces;
	}
	async discover(connection) {
		const configured = String(connection.dataPath ?? "").trim();
		const path = configured === "" ? join(this.memorySpaces.runner.effectiveDataDir(), "state", "holographic", "store.json") : isAbsolute(configured) ? configured : resolve(this.memorySpaces.runner.effectiveDataDir(), configured);
		const label = basename(path).replace(/\.json$/iu, "") || "Holographic";
		return [{
			externalId: path,
			name: label === "store" ? "Holographic" : label,
			description: `Holographic fact store at ${path}`,
			connection: {
				defaultTrust: .5,
				minTrust: .3
			}
		}];
	}
	async status(body) {
		try {
			const path = this.path(body);
			const store = this.loadCachedFromPath(path);
			return {
				healthy: true,
				stats: this.stats(store.facts, path)
			};
		} catch (error) {
			return {
				healthy: false,
				error: error instanceof Error ? error.message : String(error)
			};
		}
	}
	async search(body, request) {
		const cached = this.loadCached(body);
		const { facts } = cached;
		if (facts.length === 0) return { results: [] };
		const index = this.ensureIndex(cached);
		const connection = this.connection(body);
		const minTrust = clampTrust(Number(connection.minTrust ?? .3));
		const queryTerms = terms(request.query);
		const queryTermCount = queryTerms.size;
		const query = request.query.toLocaleLowerCase();
		const queryWords = new Set(query.match(WORD) ?? []);
		const limit = Math.min(Math.max(request.limit ?? 10, 1), 50);
		const sharedCounts = new Int32Array(facts.length);
		for (const term of queryTerms) {
			const postings = index.searchPostings.get(term);
			if (postings === void 0) continue;
			for (let k = 0; k < postings.length; k += 1) sharedCounts[postings[k]] = (sharedCounts[postings[k]] ?? 0) + 1;
		}
		const candidates = [];
		for (let i = 0; i < facts.length; i += 1) {
			const fact = facts[i];
			if (fact.trustScore < minTrust || request.category !== void 0 && fact.category !== request.category) continue;
			const indexed = index.indexedFacts[i];
			const shared = sharedCounts[i];
			const lexical = shared === 0 ? 0 : shared / (queryTermCount + indexed.searchTermCount - shared);
			const phrase = indexed.contentLower.includes(query) ? 1 : 0;
			const entity = matchesPreparedEntities(query, queryWords, indexed.entityMatchers) ? 1 : 0;
			const relevance = Math.max(lexical, phrase * .9, entity * .8);
			if (relevance > 0) candidates.push({
				fact,
				score: relevance * fact.trustScore
			});
		}
		return { results: topScored(candidates, limit).map((result) => insight(result.fact, result.score)) };
	}
	async list(body, request) {
		if (request.query !== void 0 && request.query.trim() !== "") return (await this.search(body, {
			query: request.query,
			...request.category === void 0 ? {} : { category: request.category },
			...request.limit === void 0 ? {} : { limit: request.limit }
		})).results;
		const cached = this.loadCached(body);
		const minTrust = clampTrust(Number(this.connection(body).minTrust ?? .3));
		return cached.facts.filter((fact) => fact.trustScore >= minTrust && (request.category === void 0 || fact.category === request.category)).sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)).slice(0, Math.min(Math.max(request.limit ?? 200, 1), 1e3)).map((fact) => insight(fact));
	}
	async graph(body) {
		const facts = await this.list(body, { limit: 500 });
		const entities = [...new Set(facts.flatMap((fact) => fact.entities ?? []))];
		return {
			nodes: [...facts.map((fact) => ({
				...fact,
				color: "#6574d9",
				kind: "memory"
			})), ...entities.map((entity) => ({
				id: `entity:${encodeURIComponent(entity)}`,
				content: entity,
				color: "#2ecc71",
				kind: "entity"
			}))],
			edges: facts.flatMap((fact) => (fact.entities ?? []).map((entity) => ({
				sourceId: fact.id,
				targetId: `entity:${encodeURIComponent(entity)}`,
				label: "entity",
				color: "#2ecc71",
				type: "entity"
			}))),
			generatedAt: (/* @__PURE__ */ new Date()).toISOString()
		};
	}
	async related(body, id, _depth) {
		const cached = this.loadCached(body);
		const sourceIndex = cached.byId.get(id);
		if (sourceIndex === void 0) return [];
		const { facts } = cached;
		const index = this.ensureIndex(cached);
		const source = facts[sourceIndex];
		const sourceIndexed = index.indexedFacts[sourceIndex];
		const sourceEntities = new Set(sourceIndexed.entitiesLower);
		const sourceTerms = terms(source.content);
		const sourceTermCount = sourceTerms.size;
		const minTrust = clampTrust(Number(this.connection(body).minTrust ?? .3));
		const sharedTermCounts = new Int32Array(facts.length);
		for (const term of sourceTerms) {
			const postings = index.contentPostings.get(term);
			if (postings === void 0) continue;
			for (let k = 0; k < postings.length; k += 1) sharedTermCounts[postings[k]] = (sharedTermCounts[postings[k]] ?? 0) + 1;
		}
		const sharedEntityCounts = new Int32Array(facts.length);
		for (const entityLower of sourceEntities) {
			const postings = index.entityPostings.get(entityLower);
			if (postings === void 0) continue;
			for (let k = 0; k < postings.length; k += 1) sharedEntityCounts[postings[k]] = (sharedEntityCounts[postings[k]] ?? 0) + 1;
		}
		const candidates = [];
		for (let i = 0; i < facts.length; i += 1) {
			if (i === sourceIndex) continue;
			const sharedTerms = sharedTermCounts[i];
			const sharedEntities = sharedEntityCounts[i];
			if (sharedTerms === 0 && sharedEntities === 0) continue;
			const fact = facts[i];
			if (fact.trustScore < minTrust) continue;
			const entityScore = sharedEntities === 0 ? 0 : Math.min(1, .5 + sharedEntities * .2);
			const termScore = sharedTerms === 0 ? 0 : sharedTerms / (sourceTermCount + index.indexedFacts[i].contentTermCount - sharedTerms);
			const score = Math.max(entityScore, termScore) * fact.trustScore;
			if (score > 0) candidates.push({
				fact,
				score
			});
		}
		return topScored(candidates, 20).map((result) => insight(result.fact, result.score));
	}
	async remember(body, request) {
		if (request.importance !== void 0 && (!Number.isInteger(request.importance) || request.importance < 1 || request.importance > 5)) throw new Error("importance must be an integer from 1 through 5");
		const path = this.path(body);
		const cached = this.loadCachedFromPath(path);
		const trimmed = request.content.trim();
		const existing = cached.byContent.get(trimmed);
		if (existing !== void 0) return {
			action: "skipped",
			provider: this.id,
			id: existing.id,
			content: existing.content,
			summary: "Holographic already contains this fact."
		};
		const now = (/* @__PURE__ */ new Date()).toISOString();
		const connection = this.connection(body);
		const fact = {
			id: `holo-${randomUUID()}`,
			content: trimmed,
			category: request.category ?? "general",
			tags: [...new Set(request.tags ?? [])],
			entities: extractEntities(request.content, request.entities),
			trustScore: request.importance === void 0 ? clampTrust(Number(connection.defaultTrust ?? .5)) : request.importance / 5,
			importance: request.importance ?? 3,
			createdAt: now,
			updatedAt: now
		};
		const nextFacts = [...cached.facts, fact];
		this.saveToPath(path, {
			version: 1,
			facts: nextFacts
		}, cached, fact);
		return {
			action: "stored",
			provider: this.id,
			id: fact.id,
			summary: "Holographic stored the structured fact."
		};
	}
	async forget(body, id) {
		const path = this.path(body);
		const cached = this.loadCachedFromPath(path);
		if (!cached.byId.has(id)) throw new Error(`unknown Holographic fact: ${id}`);
		const nextFacts = cached.facts.filter((fact) => fact.id !== id);
		if (nextFacts.length === cached.facts.length) throw new Error(`unknown Holographic fact: ${id}`);
		this.saveToPath(path, {
			version: 1,
			facts: nextFacts
		});
		return {
			action: "deleted",
			provider: this.id,
			id
		};
	}
	connection(body) {
		if ((body.provider.typeId ?? body.provider.id) !== this.id) throw new Error(`Holographic cannot serve provider ${body.provider.id}`);
		return this.memorySpaces.providerConnection(body.id, body.provider.id);
	}
	path(body) {
		const configured = String(this.connection(body).dataPath ?? "").trim();
		if (configured === "") return join(this.memorySpaces.runner.effectiveDataDir(), "state", "holographic", "store.json");
		return isAbsolute(configured) ? configured : resolve(this.memorySpaces.runner.effectiveDataDir(), configured);
	}
	ensureIndex(cached) {
		if (cached.index === void 0) cached.index = buildSearchIndex(cached.facts);
		return cached.index;
	}
	rememberStoreCache(path, entry) {
		this.storeCache.delete(path);
		if (this.storeCache.size >= MAX_CACHED_HOLOGRAPHIC_STORES) {
			const oldest = this.storeCache.keys().next().value;
			if (oldest !== void 0) this.storeCache.delete(oldest);
		}
		this.storeCache.set(path, entry);
	}
	loadCached(body) {
		return this.loadCachedFromPath(this.path(body));
	}
	loadCachedFromPath(path) {
		const identity = regularFileIdentity(path);
		const cached = this.storeCache.get(path);
		if (identity !== void 0 && cached?.identity === identity) {
			this.storeCache.delete(path);
			this.storeCache.set(path, cached);
			return cached;
		}
		this.storeCache.delete(path);
		if (!existsSync(path)) {
			const empty = buildCachedStore("missing", []);
			if (identity === "missing") this.rememberStoreCache(path, empty);
			return empty;
		}
		const value = JSON.parse(readFileSync(path, "utf8"));
		if (value.version !== 1 || !Array.isArray(value.facts)) throw new Error(`invalid Holographic fact store: ${path}`);
		const built = buildCachedStore(identity ?? "", value.facts);
		if (identity !== void 0 && regularFileIdentity(path) === identity) this.rememberStoreCache(path, built);
		return built;
	}
	saveToPath(path, store, previousCached, appendedFact) {
		this.storeCache.delete(path);
		mkdirSync(dirname(path), {
			recursive: true,
			mode: 448
		});
		const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
		try {
			writeFileSync(temporary, `${JSON.stringify(store, null, 2)}\n`, {
				encoding: "utf8",
				mode: 384
			});
			renameSync(temporary, path);
			chmodSync(path, 384);
		} finally {
			rmSync(temporary, { force: true });
		}
		const identity = regularFileIdentity(path);
		if (identity === void 0 || identity === "missing") return;
		if (previousCached !== void 0 && appendedFact !== void 0) {
			const newIndex = previousCached.facts.length;
			previousCached.identity = identity;
			previousCached.facts = store.facts;
			if (!previousCached.byContent.has(appendedFact.content)) previousCached.byContent.set(appendedFact.content, appendedFact);
			if (!previousCached.byId.has(appendedFact.id)) previousCached.byId.set(appendedFact.id, newIndex);
			if (previousCached.index !== void 0) appendFactToIndex(appendedFact, newIndex, previousCached.index);
			this.rememberStoreCache(path, previousCached);
			return;
		}
		this.rememberStoreCache(path, buildCachedStore(identity, store.facts));
	}
	stats(facts, path) {
		const byCategory = {};
		const entityCounts = /* @__PURE__ */ new Map();
		let edgeCount = 0;
		for (const fact of facts) {
			byCategory[fact.category] = (byCategory[fact.category] ?? 0) + 1;
			edgeCount += fact.entities.length;
			for (const entity of fact.entities) entityCounts.set(entity, (entityCounts.get(entity) ?? 0) + 1);
		}
		return {
			totalInsights: facts.length,
			deletedInsights: 0,
			edgeCount,
			oplogCount: 0,
			dbSizeBytes: existsSync(path) ? statSync(path).size : 0,
			byCategory,
			topEntities: [...entityCounts].map(([entity, count]) => ({
				entity,
				count
			})).sort((left, right) => right.count - left.count).slice(0, 20)
		};
	}
};
//#endregion
//#region src/index.ts
const definition = defineMemorySpaceProviderDefinition({
	manifest: {
		apiVersion: MEMORY_SPACE_PROVIDER_API_VERSION,
		kind: "provider",
		typeId: descriptor.id,
		packageName: "dsh-mnemon-provider-holographic",
		version: "0.5.12",
		label: descriptor.label,
		icon: descriptor.icon,
		summary: descriptor.summary,
		...descriptor.summaryI18nKey === void 0 ? {} : { summaryI18nKey: descriptor.summaryI18nKey },
		origin: descriptor.origin,
		locality: descriptor.kind,
		workspaceBinding: descriptor.workspaceBinding,
		capabilities: descriptor.capabilities,
		fields: descriptor.fields,
		secrets: descriptor.fields.filter((field) => field.input === "secret").map((field) => field.key),
		scoreSemantics: "normalized-relevance"
	},
	create: (context) => new HolographicProvider(context.memorySpaces ?? context.memoryBodies)
});
var src_default = defineMemorySpaceProvider({
	id: descriptor.id,
	apply(ctx, host) {
		host.install(ctx, definition);
	}
});
//#endregion
export { HolographicProvider, src_default as default, definition, descriptor };
