import { MEMORY_CAPABILITIES, MEMORY_PLUGIN_API_VERSION, MEMORY_VIEW_EXTENSION_SLOTS } from "./contracts.js";
//#region src/core/definitions.ts
const ID = /^[a-z][a-z0-9-]{0,127}$/u;
const PACKAGE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u;
const CAPABILITIES = new Set(MEMORY_CAPABILITIES);
const PLUGIN_CAPABILITY = /^[a-z][a-z0-9.-]{0,127}$/u;
const MAX_JSON_DEPTH = 48;
const VALIDATED_FROZEN_SPAN = /* @__PURE__ */ new WeakMap();
const CANONICAL_CACHE = /* @__PURE__ */ new WeakMap();
const DEFINED_PLUGINS = /* @__PURE__ */ new WeakSet();
const DEFINED_SOURCES = /* @__PURE__ */ new WeakSet();
const DEFINED_STRATEGIES = /* @__PURE__ */ new WeakSet();
const DEFINED_EXTENSIONS = /* @__PURE__ */ new WeakSet();
const KEY_ORDER_CACHE = /* @__PURE__ */ new Map();
function orderedObjectKeys(keys) {
	let cacheable = keys.length <= 16;
	if (cacheable) {
		for (let i = 0; i < keys.length; i++) if (keys[i].includes("\0")) {
			cacheable = false;
			break;
		}
	}
	const signature = cacheable ? keys.join("\0") : "";
	if (cacheable) {
		const cached = KEY_ORDER_CACHE.get(signature);
		if (cached !== void 0) return cached;
	}
	const entries = keys.map((key, index) => ({
		key,
		index,
		prefix: `${JSON.stringify(key)}:`
	}));
	entries.sort((left, right) => left.key.localeCompare(right.key));
	const resolved = entries.map(({ index, prefix }) => ({
		index,
		prefix
	}));
	if (cacheable) {
		if (KEY_ORDER_CACHE.size >= 512) KEY_ORDER_CACHE.clear();
		KEY_ORDER_CACHE.set(signature, resolved);
	}
	return resolved;
}
function markValidatedFrozenJson(value, span) {
	Object.freeze(value);
	VALIDATED_FROZEN_SPAN.set(value, span);
	return value;
}
function validatedFrozenSpan(value) {
	return typeof value === "object" && value !== null ? VALIDATED_FROZEN_SPAN.get(value) : void 0;
}
function requiredText(value, label, maximum = 500) {
	if (typeof value !== "string") throw new Error(`${label} must be a string`);
	const normalized = value.trim();
	if (normalized === "") throw new Error(`${label} is required`);
	if (normalized.length > maximum) throw new Error(`${label} is too long (max ${maximum} characters)`);
	return normalized;
}
function id(value, label) {
	const normalized = requiredText(value, label, 128);
	if (!ID.test(normalized)) throw new Error(`${label} must match [a-z][a-z0-9-]{0,127}`);
	return normalized;
}
function sourceRoles(value) {
	if (value.includes("*")) {
		if (value.length !== 1) throw new Error("memory Strategy supported Source roles must list the any-role wildcard alone");
		return ["*"];
	}
	return uniqueIds(value, "memory Strategy supported Source role");
}
function anyStrategyTarget(slot) {
	if (!MEMORY_VIEW_EXTENSION_SLOTS.includes(slot)) throw new Error(`memory Strategy extension for any Strategy must use a standard slot: ${String(slot)}`);
	return "*";
}
function positiveInteger(value, label, maximum = 1e6) {
	if (!Number.isInteger(value) || value < 1 || value > maximum) throw new Error(`${label} must be an integer within 1..${maximum}`);
	return value;
}
function canonicalMemoryJson(value, label = "memory value", ancestors, depth = 0) {
	if (depth > MAX_JSON_DEPTH) throw new Error(`${label} is nested too deeply`);
	if (value === null) return "null";
	if (typeof value === "boolean") return value ? "true" : "false";
	if (typeof value === "string") return JSON.stringify(value);
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new Error(`${label} contains a non-finite number`);
		return Object.is(value, -0) ? "0" : String(value);
	}
	if (typeof value !== "object") throw new Error(`${label} contains a non-JSON value`);
	const frozenSpan = VALIDATED_FROZEN_SPAN.get(value);
	if (frozenSpan !== void 0) {
		if (depth + frozenSpan > MAX_JSON_DEPTH) throw new Error(`${label} is nested too deeply`);
		const cached = CANONICAL_CACHE.get(value);
		if (cached !== void 0) return cached;
		const computed = serializeObjectOrArray(value, label, void 0, depth);
		CANONICAL_CACHE.set(value, computed);
		return computed;
	}
	const activeAncestors = ancestors ?? /* @__PURE__ */ new Set();
	if (activeAncestors.has(value)) throw new Error(`${label} contains a cycle`);
	activeAncestors.add(value);
	try {
		return serializeObjectOrArray(value, label, activeAncestors, depth);
	} finally {
		activeAncestors.delete(value);
	}
}
function serializeObjectOrArray(value, label, ancestors, depth) {
	if (Array.isArray(value)) {
		const length = value.length;
		if (length === 0) return "[]";
		let out = "[";
		for (let i = 0; i < length; i++) {
			if (i > 0) out += ",";
			out += canonicalMemoryJson(value[i], label, ancestors, depth + 1);
		}
		return `${out}]`;
	}
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) throw new Error(`${label} contains a non-JSON object`);
	const record = value;
	const keys = Object.keys(record);
	const count = keys.length;
	if (count === 0) return "{}";
	if (count === 1) {
		const key = keys[0];
		const item = record[key];
		return `{${JSON.stringify(key)}:${canonicalMemoryJson(item, label, ancestors, depth + 1)}}`;
	}
	const rawValues = new Array(count);
	for (let i = 0; i < count; i++) rawValues[i] = record[keys[i]];
	const order = orderedObjectKeys(keys);
	let out = "{";
	for (let i = 0; i < count; i++) {
		if (i > 0) out += ",";
		const entry = order[i];
		out += entry.prefix + canonicalMemoryJson(rawValues[entry.index], label, ancestors, depth + 1);
	}
	return `${out}}`;
}
function isPlainObject(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}
function deepFreeze(value) {
	if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
	for (const child of Object.values(value)) deepFreeze(child);
	return Object.freeze(value);
}
function trivialChildSpan(value, childDepth) {
	if (value === null || typeof value === "boolean" || typeof value === "string") return childDepth <= MAX_JSON_DEPTH ? 0 : void 0;
	if (typeof value === "number") return Number.isFinite(value) && childDepth <= MAX_JSON_DEPTH ? 0 : void 0;
	if (typeof value === "object") {
		const span = VALIDATED_FROZEN_SPAN.get(value);
		if (span !== void 0 && childDepth + span <= MAX_JSON_DEPTH) return span;
	}
}
function cloneJsonNode(node, label, ancestors, clones, depth) {
	if (depth > MAX_JSON_DEPTH) throw new Error(`${label} is nested too deeply`);
	if (node === null || typeof node === "boolean" || typeof node === "string") return {
		value: node,
		span: 0
	};
	if (typeof node === "number") {
		if (!Number.isFinite(node)) throw new Error(`${label} contains a non-finite number`);
		return {
			value: node,
			span: 0
		};
	}
	if (typeof node !== "object") throw new Error(`${label} contains a non-JSON value`);
	const frozenSpan = VALIDATED_FROZEN_SPAN.get(node);
	if (frozenSpan !== void 0) {
		if (depth + frozenSpan > MAX_JSON_DEPTH) throw new Error(`${label} is nested too deeply`);
		return {
			value: node,
			span: frozenSpan
		};
	}
	if (ancestors.has(node)) throw new Error(`${label} contains a cycle`);
	const existing = clones.get(node);
	if (existing !== void 0) {
		if (depth + existing.span > MAX_JSON_DEPTH) throw new Error(`${label} is nested too deeply`);
		return existing;
	}
	ancestors.add(node);
	try {
		if (Array.isArray(node)) {
			const length = node.length;
			const copy = new Array(length);
			let maxChildSpan = -1;
			const nextDepth = depth + 1;
			for (let index = 0; index < length; index++) if (index in node) {
				const element = node[index];
				const trivial = trivialChildSpan(element, nextDepth);
				if (trivial !== void 0) {
					copy[index] = element;
					if (trivial > maxChildSpan) maxChildSpan = trivial;
				} else {
					const child = cloneJsonNode(element, label, ancestors, clones, nextDepth);
					copy[index] = child.value;
					if (child.span > maxChildSpan) maxChildSpan = child.span;
				}
			}
			const span = maxChildSpan < 0 ? 0 : 1 + maxChildSpan;
			markValidatedFrozenJson(copy, span);
			const result = {
				value: copy,
				span
			};
			clones.set(node, result);
			return result;
		}
		const prototype = Object.getPrototypeOf(node);
		if (prototype !== Object.prototype && prototype !== null) throw new Error(`${label} contains a non-JSON object`);
		const record = node;
		const keys = Object.keys(record);
		const count = keys.length;
		const copy = prototype === null ? Object.create(null) : {};
		if (count === 0) {
			markValidatedFrozenJson(copy, 0);
			const emptyResult = {
				value: copy,
				span: 0
			};
			clones.set(node, emptyResult);
			return emptyResult;
		}
		const nextDepth = depth + 1;
		let maxChildSpan = -1;
		if (count === 1) {
			const key = keys[0];
			const raw = record[key];
			const trivial = trivialChildSpan(raw, nextDepth);
			let resolvedValue;
			if (trivial !== void 0) {
				resolvedValue = raw;
				maxChildSpan = trivial;
			} else {
				const child = cloneJsonNode(raw, label, ancestors, clones, nextDepth);
				resolvedValue = child.value;
				maxChildSpan = child.span;
			}
			setOwnDataProperty(copy, key, resolvedValue);
		} else {
			const rawValues = new Array(count);
			let nonTrivialCount = 0;
			let singleNonTrivialIndex = -1;
			for (let i = 0; i < count; i++) {
				const raw = record[keys[i]];
				rawValues[i] = raw;
				const trivial = trivialChildSpan(raw, nextDepth);
				if (trivial !== void 0) {
					if (trivial > maxChildSpan) maxChildSpan = trivial;
				} else {
					nonTrivialCount += 1;
					singleNonTrivialIndex = i;
				}
			}
			if (nonTrivialCount === 1) {
				const child = cloneJsonNode(rawValues[singleNonTrivialIndex], label, ancestors, clones, nextDepth);
				rawValues[singleNonTrivialIndex] = child.value;
				if (child.span > maxChildSpan) maxChildSpan = child.span;
			} else if (nonTrivialCount > 1) {
				const nonTrivialIndices = [];
				for (let i = 0; i < count; i++) if (trivialChildSpan(rawValues[i], nextDepth) === void 0) nonTrivialIndices.push(i);
				nonTrivialIndices.sort((left, right) => keys[left].localeCompare(keys[right]));
				for (let i = 0; i < nonTrivialIndices.length; i++) {
					const idx = nonTrivialIndices[i];
					const child = cloneJsonNode(rawValues[idx], label, ancestors, clones, nextDepth);
					rawValues[idx] = child.value;
					if (child.span > maxChildSpan) maxChildSpan = child.span;
				}
			}
			for (let i = 0; i < count; i++) setOwnDataProperty(copy, keys[i], rawValues[i]);
		}
		const span = 1 + maxChildSpan;
		markValidatedFrozenJson(copy, span);
		const result = {
			value: copy,
			span
		};
		clones.set(node, result);
		return result;
	} finally {
		ancestors.delete(node);
	}
}
function setOwnDataProperty(target, key, value) {
	if (key === "__proto__") Object.defineProperty(target, key, {
		value,
		enumerable: true,
		configurable: true,
		writable: true
	});
	else target[key] = value;
}
function jsonClone(value, label) {
	if (value === null || typeof value === "boolean" || typeof value === "string") return value;
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new Error(`${label} contains a non-finite number`);
		return value;
	}
	if (typeof value === "object" && VALIDATED_FROZEN_SPAN.has(value)) return value;
	return cloneJsonNode(value, label, /* @__PURE__ */ new Set(), /* @__PURE__ */ new Map(), 0).value;
}
function uniqueIds(values, label) {
	const output = [];
	const seen = /* @__PURE__ */ new Set();
	for (const value of values) {
		const normalized = id(value, label);
		if (seen.has(normalized)) throw new Error(`${label} is duplicated: ${normalized}`);
		seen.add(normalized);
		output.push(normalized);
	}
	return output;
}
function validateProvenance(value, expectedPackage) {
	const packageName = requiredText(value.packageName, "memory package name", 214);
	if (!PACKAGE.test(packageName)) throw new Error(`invalid memory package name: ${packageName}`);
	if (packageName !== expectedPackage) throw new Error(`memory package provenance does not match manifest: ${packageName} != ${expectedPackage}`);
	const entryId = requiredText(value.entryId, "memory Entry id", 300);
	const artifactDigest = value.artifactDigest === void 0 ? void 0 : requiredText(value.artifactDigest, "memory artifact digest", 500);
	return markValidatedFrozenJson({
		packageName,
		entryId,
		...artifactDigest === void 0 ? {} : { artifactDigest }
	}, 1);
}
function validateCapabilities(values, label) {
	const normalized = uniqueIds(values, label);
	for (const capability of normalized) if (!CAPABILITIES.has(capability)) throw new Error(`${label} contains unsupported capability: ${capability}`);
	return normalized;
}
const LOCALE_TAG = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/u;
function localizedText(value, label) {
	const result = {
		en: requiredText(value.en, `${label} (English)`, 4e3),
		"zh-CN": requiredText(value["zh-CN"], `${label} (Simplified Chinese)`, 4e3)
	};
	for (const [key, entry] of Object.entries(value)) {
		if (key === "en" || key === "zh-CN" || !LOCALE_TAG.test(key) || typeof entry !== "string") continue;
		const translation = entry.trim();
		if (translation.length > 0 && translation.length <= 4e3) result[key] = translation;
	}
	return markValidatedFrozenJson(result, 1);
}
function pluginCapabilities(values, label) {
	const output = [];
	const seen = /* @__PURE__ */ new Set();
	for (const value of values) {
		const normalized = requiredText(value, label, 128);
		if (!PLUGIN_CAPABILITY.test(normalized)) throw new Error(`${label} must match [a-z][a-z0-9.-]{0,127}`);
		if (seen.has(normalized)) throw new Error(`${label} is duplicated: ${normalized}`);
		seen.add(normalized);
		output.push(normalized);
	}
	return output;
}
function defineMemoryPlugin(value) {
	if (DEFINED_PLUGINS.has(value)) return value;
	if ("apiVersion" in value && value.apiVersion !== "dsh-mnemon/plugin/v1") throw new Error(`unsupported memory plugin API: ${String(value.apiVersion)}`);
	const packageName = requiredText(value.packageName, "memory plugin packageName", 214);
	if (!PACKAGE.test(packageName)) throw new Error(`invalid memory plugin packageName: ${packageName}`);
	const roles = markValidatedFrozenJson(uniqueIds(value.roles, "memory plugin role"), 1);
	if (roles.length === 0 || roles.some((role) => ![
		"source",
		"strategy",
		"strategy-extension"
	].includes(role))) throw new Error("memory plugin must declare at least one supported contribution role");
	const providedIds = pluginCapabilities(value.provides.map((capability) => capability.id), "memory plugin provided capability");
	const provides = markValidatedFrozenJson(value.provides.map((capability, index) => markValidatedFrozenJson({
		id: providedIds[index],
		...capability.exclusive === true ? { exclusive: true } : {}
	}, 1)), 2);
	if (provides.length === 0) throw new Error("memory plugin must provide at least one capability");
	const requires = pluginCapabilities(value.requires ?? [], "memory plugin required capability");
	const selfProvided = new Set(providedIds);
	for (const requirement of requires) if (selfProvided.has(requirement)) throw new Error(`memory plugin cannot require its own capability: ${requirement}`);
	const frozenRequires = requires.length === 0 ? void 0 : markValidatedFrozenJson(requires, 1);
	const descriptor = markValidatedFrozenJson({
		apiVersion: MEMORY_PLUGIN_API_VERSION,
		packageName,
		label: localizedText(value.label, "memory plugin label"),
		description: localizedText(value.description, "memory plugin description"),
		roles,
		provides,
		...frozenRequires === void 0 ? {} : { requires: frozenRequires }
	}, 3);
	DEFINED_PLUGINS.add(descriptor);
	return descriptor;
}
function validateRoute(route) {
	const inputSchema = jsonClone(route.inputSchema, "memory Source route input schema");
	const schemaSpan = validatedFrozenSpan(inputSchema) ?? 0;
	const normalized = {
		id: id(route.id, "memory Source route id"),
		description: requiredText(route.description, "memory Source route description", 2e3),
		capability: id(route.capability, "memory Source route capability"),
		inputSchema,
		maxCalls: positiveInteger(route.maxCalls, "memory Source route maxCalls", 100),
		...route.maxResults === void 0 ? {} : { maxResults: positiveInteger(route.maxResults, "memory Source route maxResults", 1e4) },
		...route.maxCharacters === void 0 ? {} : { maxCharacters: positiveInteger(route.maxCharacters, "memory Source route maxCharacters", 1e7) }
	};
	if (!CAPABILITIES.has(normalized.capability)) throw new Error(`unsupported memory Source route capability: ${normalized.capability}`);
	return markValidatedFrozenJson(normalized, 1 + schemaSpan);
}
function validateAction(action) {
	const inputSchema = jsonClone(action.inputSchema, "memory Source action input schema");
	const schemaSpan = validatedFrozenSpan(inputSchema) ?? 0;
	const normalized = {
		id: id(action.id, "memory Source action id"),
		description: requiredText(action.description, "memory Source action description", 2e3),
		capability: id(action.capability, "memory Source action capability"),
		inputSchema,
		...action.authority === void 0 ? {} : { authority: requiredText(action.authority, "memory Source action authority", 300) }
	};
	if (!CAPABILITIES.has(normalized.capability)) throw new Error(`unsupported memory Source action capability: ${normalized.capability}`);
	return markValidatedFrozenJson(normalized, 1 + schemaSpan);
}
function defineMemorySource(definition) {
	if (DEFINED_SOURCES.has(definition)) return definition;
	const manifest = definition.manifest;
	if (manifest.apiVersion !== "dsh-mnemon/v1") throw new Error(`unsupported memory Source API: ${String(manifest.apiVersion)}`);
	if (manifest.kind !== "source") throw new Error("memory Source manifest kind must be source");
	const typeId = id(manifest.typeId, "memory Source typeId");
	const packageName = requiredText(manifest.packageName, "memory Source packageName", 214);
	if (!PACKAGE.test(packageName)) throw new Error(`invalid memory Source packageName: ${packageName}`);
	const role = id(manifest.role, "memory Source role");
	if (manifest.consistency !== "exact-snapshot" && manifest.consistency !== "namespace-pinned-live-read") throw new Error(`unsupported memory Source consistency: ${String(manifest.consistency)}`);
	if (typeof definition.create !== "function") throw new Error(`memory Source create() is required: ${typeId}`);
	const routes = (manifest.routes ?? []).map(validateRoute);
	uniqueIds(routes.map((route) => route.id), "memory Source route id");
	const actions = (manifest.actions ?? []).map(validateAction);
	uniqueIds(actions.map((action) => action.id), "memory Source action id");
	const normalizedManifest = jsonClone({
		...manifest,
		typeId,
		packageName,
		role,
		capabilities: validateCapabilities(manifest.capabilities, "memory Source capability"),
		routes,
		actions
	}, "memory Source manifest");
	const defined = Object.freeze({
		manifest: normalizedManifest,
		create: definition.create
	});
	DEFINED_SOURCES.add(defined);
	return defined;
}
function defineMemoryStrategy(definition) {
	if (DEFINED_STRATEGIES.has(definition)) return definition;
	const manifest = definition.manifest;
	if (manifest.apiVersion !== "dsh-mnemon/v1") throw new Error(`unsupported memory Strategy API: ${String(manifest.apiVersion)}`);
	if (manifest.kind !== "strategy") throw new Error("memory Strategy manifest kind must be strategy");
	const typeId = id(manifest.typeId, "memory Strategy typeId");
	const packageName = requiredText(manifest.packageName, "memory Strategy packageName", 214);
	if (!PACKAGE.test(packageName)) throw new Error(`invalid memory Strategy packageName: ${packageName}`);
	if (manifest.deterministic !== true) throw new Error("memory Strategy must declare deterministic: true");
	if (typeof definition.compose !== "function") throw new Error(`memory Strategy compose() is required: ${typeId}`);
	if (definition.createTurn !== void 0 && typeof definition.createTurn !== "function") throw new Error("memory Strategy createTurn must be a function");
	if (manifest.workflows !== void 0 && !Array.isArray(manifest.workflows)) throw new Error("memory Strategy workflows must be a list");
	const normalizedManifest = jsonClone({
		...manifest,
		typeId,
		packageName,
		supportedSourceRoles: sourceRoles(manifest.supportedSourceRoles),
		maxSources: positiveInteger(manifest.maxSources, "memory Strategy maxSources", 1e3),
		maxRoutes: positiveInteger(manifest.maxRoutes, "memory Strategy maxRoutes", 1e3),
		maxActions: positiveInteger(manifest.maxActions, "memory Strategy maxActions", 1e3),
		...manifest.extensionSlots === void 0 ? {} : { extensionSlots: uniqueIds(manifest.extensionSlots, "memory Strategy extension slot") },
		...manifest.workflows === void 0 ? {} : { workflows: uniqueIds(manifest.workflows, "memory Strategy workflow") }
	}, "memory Strategy manifest");
	const defined = Object.freeze({
		manifest: normalizedManifest,
		compose: definition.compose,
		...definition.createTurn === void 0 ? {} : { createTurn: definition.createTurn }
	});
	DEFINED_STRATEGIES.add(defined);
	return defined;
}
function defineMemoryStrategyExtension(definition) {
	if (DEFINED_EXTENSIONS.has(definition)) return definition;
	const manifest = definition.manifest;
	if (manifest.apiVersion !== "dsh-mnemon/v1") throw new Error(`unsupported memory Strategy extension API: ${String(manifest.apiVersion)}`);
	if (manifest.kind !== "strategy-extension") throw new Error("memory Strategy extension kind must be strategy-extension");
	const packageName = requiredText(manifest.packageName, "memory Strategy extension packageName", 214);
	if (!PACKAGE.test(packageName)) throw new Error(`invalid memory Strategy extension packageName: ${packageName}`);
	if (manifest.deterministic !== true) throw new Error("memory Strategy extension must declare deterministic: true");
	if (typeof definition.contribute !== "function") throw new Error("memory Strategy extension contribute() is required");
	const defined = Object.freeze({
		manifest: jsonClone({
			...manifest,
			packageName,
			typeId: id(manifest.typeId, "memory Strategy extension typeId"),
			strategyTypeId: manifest.strategyTypeId === "*" ? anyStrategyTarget(manifest.slot) : id(manifest.strategyTypeId, "memory Strategy extension target"),
			slot: id(manifest.slot, "memory Strategy extension slot")
		}, "memory Strategy extension manifest"),
		contribute: definition.contribute
	});
	DEFINED_EXTENSIONS.add(defined);
	return defined;
}
//#endregion
export { defineMemoryStrategy as a, isPlainObject as c, positiveInteger as d, requiredText as f, validatedFrozenSpan as g, validateProvenance as h, defineMemorySource as i, jsonClone as l, validateCapabilities as m, deepFreeze as n, defineMemoryStrategyExtension as o, uniqueIds as p, defineMemoryPlugin as r, id as s, canonicalMemoryJson as t, markValidatedFrozenJson as u };
