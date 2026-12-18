import { DEFAULT_MEMORY_VIEW_BUDGET } from "./contracts.js";
import { a as defineMemoryStrategy, d as positiveInteger, f as requiredText, g as validatedFrozenSpan, h as validateProvenance, i as defineMemorySource, l as jsonClone, m as validateCapabilities, n as deepFreeze, o as defineMemoryStrategyExtension, p as uniqueIds, r as defineMemoryPlugin, s as id, t as canonicalMemoryJson, u as markValidatedFrozenJson } from "./definitions-BjVmMuNf.js";
import { createHash } from "node:crypto";
import { setMaxListeners } from "node:events";
//#region src/core/source-calls.ts
const SAFE_ERRNO_CODES = /* @__PURE__ */ new Set([
	"EACCES",
	"EPERM",
	"ENOENT",
	"ENOTDIR",
	"EISDIR",
	"ELOOP",
	"ENOSPC",
	"EROFS",
	"EBUSY",
	"EIO",
	"EMFILE",
	"ENFILE",
	"ENAMETOOLONG",
	"EEXIST",
	"ENOTEMPTY",
	"ETIMEDOUT",
	"ECONNREFUSED",
	"ECONNRESET",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"EAI_AGAIN",
	"ENOTFOUND"
]);
const SAFE_REASON_CODES = /* @__PURE__ */ new Set([
	"workspace-unavailable",
	"invalid-index",
	"invalid-json",
	"lock-timeout"
]);
function safeFailureReasonCode(cause) {
	if (typeof cause === "object" && cause !== null && "code" in cause) {
		const code = cause.code;
		if (typeof code === "string" && (SAFE_ERRNO_CODES.has(code) || SAFE_REASON_CODES.has(code))) return code;
	}
	if (cause instanceof SyntaxError) return "invalid-json";
}
function isPromiseLike(value) {
	return (typeof value === "object" && value !== null || typeof value === "function") && typeof value.then === "function";
}
var SourceReadFailure = class extends Error {
	diagnostic;
	reasonCode;
	constructor(sourceInstanceKey, phase, timeout, cause) {
		const reasonCode = timeout ? void 0 : safeFailureReasonCode(cause);
		const suffix = reasonCode === void 0 ? "" : ` (${reasonCode})`;
		super(`Memory Source ${sourceInstanceKey} ${phase}() ${timeout ? "timed out" : "failed"}${suffix}`, cause === void 0 ? void 0 : { cause });
		this.reasonCode = reasonCode;
		this.diagnostic = {
			code: `source-${phase}-${timeout ? "timeout" : "failed"}`,
			message: this.message,
			contributionInstanceKey: sourceInstanceKey
		};
	}
};
async function readSource(sourceInstanceKey, phase, timeoutMs, execute, signal) {
	signal?.throwIfAborted();
	const controller = new AbortController();
	let initial;
	try {
		initial = execute(controller.signal);
	} catch (error) {
		if (signal?.aborted) throw signal.reason;
		if (controller.signal.aborted) throw controller.signal.reason;
		throw new SourceReadFailure(sourceInstanceKey, phase, false, error);
	}
	if (!isPromiseLike(initial)) {
		signal?.throwIfAborted();
		if (controller.signal.aborted) throw controller.signal.reason;
		return initial;
	}
	let interrupt;
	const interrupted = new Promise((_resolve, reject) => {
		interrupt = reject;
	});
	const cancel = (reason) => {
		interrupt(reason);
		controller.abort(reason);
	};
	const abort = () => cancel(signal.reason);
	if (signal?.aborted) cancel(signal.reason);
	else signal?.addEventListener("abort", abort, { once: true });
	const timer = setTimeout(() => cancel(new SourceReadFailure(sourceInstanceKey, phase, true)), timeoutMs);
	try {
		const operation = Promise.resolve(initial).catch((error) => {
			if (controller.signal.aborted) throw controller.signal.reason;
			throw new SourceReadFailure(sourceInstanceKey, phase, false, error);
		});
		return await Promise.race([operation, interrupted]);
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", abort);
	}
}
//#endregion
//#region src/core/composition.ts
const INSTANCE_KEY = /^(?:source|strategy|strategy-extension):[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,299}$/u;
const PLUGIN_INSTANCE_KEY = /^plugin:[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,299}$/u;
const CAPTURED_SOURCES = /* @__PURE__ */ new WeakSet();
const CAPTURED_STRATEGIES = /* @__PURE__ */ new WeakSet();
const CAPTURED_EXTENSIONS = /* @__PURE__ */ new WeakSet();
const CAPTURED_PLUGINS = /* @__PURE__ */ new WeakSet();
const CAPTURED_SNAPSHOTS = /* @__PURE__ */ new WeakSet();
const EMPTY_CONTRIBUTIONS = Object.freeze([]);
const ENUM_CANONICAL_CACHE = /* @__PURE__ */ new WeakMap();
const VIEW_LOOKUP_INDEX = /* @__PURE__ */ new WeakMap();
function buildViewLookupIndex(routes, grants, offers) {
	const routesById = /* @__PURE__ */ new Map();
	for (let i = 0; i < routes.length; i++) {
		const route = routes[i];
		if (!routesById.has(route.id)) routesById.set(route.id, route);
	}
	const grantsByKey = /* @__PURE__ */ new Map();
	const firstGrantBySource = /* @__PURE__ */ new Map();
	for (let i = 0; i < grants.length; i++) {
		const grant = grants[i];
		const compositeKey = `${grant.sourceInstanceKey}\u0000${grant.id}`;
		if (!grantsByKey.has(compositeKey)) grantsByKey.set(compositeKey, grant);
		if (!firstGrantBySource.has(grant.sourceInstanceKey)) firstGrantBySource.set(grant.sourceInstanceKey, grant);
	}
	const offersById = /* @__PURE__ */ new Map();
	for (let i = 0; i < offers.length; i++) {
		const offer = offers[i];
		if (!offersById.has(offer.id)) offersById.set(offer.id, offer);
	}
	return {
		routesRef: routes,
		grantsRef: grants,
		offersRef: offers,
		routesById,
		grantsByKey,
		firstGrantBySource,
		offersById
	};
}
function getViewLookupIndex(view) {
	const cached = VIEW_LOOKUP_INDEX.get(view);
	if (cached !== void 0 && cached.routesRef === view.routes && cached.grantsRef === view.readGrants && cached.offersRef === view.actionOffers) return cached;
	const built = buildViewLookupIndex(view.routes, view.readGrants, view.actionOffers);
	VIEW_LOOKUP_INDEX.set(view, built);
	return built;
}
function instanceKey(value, kind) {
	const normalized = requiredText(value, `${kind} instanceKey`, 300);
	if (!INSTANCE_KEY.test(normalized) || !normalized.startsWith(`${kind}:`)) throw new Error(`${kind} instanceKey must start with ${kind}: and contain only stable identifier characters`);
	return normalized;
}
function sha256Hex(text) {
	return createHash("sha256").update(text).digest("hex");
}
function digest(value) {
	return sha256Hex(canonicalMemoryJson(value));
}
function captureInstalledSource(source) {
	if (CAPTURED_SOURCES.has(source)) return source;
	const definition = defineMemorySource(source.definition);
	const key = instanceKey(source.instanceKey, "source");
	const effectiveDigest = source.effectiveDigest === void 0 ? void 0 : requiredText(source.effectiveDigest, "memory Source effective digest", 500);
	const captured = Object.freeze({
		kind: "source",
		instanceKey: key,
		provenance: validateProvenance(source.provenance, definition.manifest.packageName),
		definition,
		...effectiveDigest === void 0 ? {} : { effectiveDigest }
	});
	CAPTURED_SOURCES.add(captured);
	return captured;
}
function captureInstalledStrategy(strategy) {
	if (CAPTURED_STRATEGIES.has(strategy)) return strategy;
	const definition = defineMemoryStrategy(strategy.definition);
	const captured = Object.freeze({
		kind: "strategy",
		instanceKey: instanceKey(strategy.instanceKey, "strategy"),
		provenance: validateProvenance(strategy.provenance, definition.manifest.packageName),
		definition
	});
	CAPTURED_STRATEGIES.add(captured);
	return captured;
}
function captureInstalledExtension(extension) {
	if (CAPTURED_EXTENSIONS.has(extension)) return extension;
	const definition = defineMemoryStrategyExtension(extension.definition);
	const captured = Object.freeze({
		kind: "strategy-extension",
		instanceKey: instanceKey(extension.instanceKey, "strategy-extension"),
		provenance: validateProvenance(extension.provenance, definition.manifest.packageName),
		definition
	});
	CAPTURED_EXTENSIONS.add(captured);
	return captured;
}
function captureInstalledPlugin(plugin) {
	if (CAPTURED_PLUGINS.has(plugin)) return plugin;
	const descriptor = defineMemoryPlugin(plugin.descriptor);
	const key = requiredText(plugin.instanceKey, "memory plugin instanceKey", 307);
	if (!PLUGIN_INSTANCE_KEY.test(key)) throw new Error("memory plugin instanceKey must start with plugin: and contain only stable identifier characters");
	const captured = Object.freeze({
		kind: "plugin",
		instanceKey: key,
		provenance: validateProvenance(plugin.provenance, descriptor.packageName),
		descriptor
	});
	CAPTURED_PLUGINS.add(captured);
	return captured;
}
function markCapturedSnapshot(snapshot) {
	CAPTURED_SNAPSHOTS.add(snapshot);
	return snapshot;
}
function validateExtensionSlotOwners(extensions) {
	if (extensions.length <= 1) return;
	const anyBySlot = /* @__PURE__ */ new Map();
	const firstBySlot = /* @__PURE__ */ new Map();
	const specificBySlot = /* @__PURE__ */ new Map();
	for (let i = 0; i < extensions.length; i++) {
		const extension = extensions[i];
		const { strategyTypeId, slot } = extension.definition.manifest;
		const anyOwner = anyBySlot.get(slot);
		if (anyOwner !== void 0) throw new Error(`memory Strategy extension slot conflict: ${strategyTypeId}/${slot} (${anyOwner}, ${extension.instanceKey})`);
		if (strategyTypeId === "*") {
			const existingFirst = firstBySlot.get(slot);
			if (existingFirst !== void 0) throw new Error(`memory Strategy extension slot conflict: ${strategyTypeId}/${slot} (${existingFirst}, ${extension.instanceKey})`);
			anyBySlot.set(slot, extension.instanceKey);
			firstBySlot.set(slot, extension.instanceKey);
		} else {
			let slotMap = specificBySlot.get(slot);
			if (slotMap === void 0) {
				slotMap = /* @__PURE__ */ new Map();
				specificBySlot.set(slot, slotMap);
			}
			const existingOwner = slotMap.get(strategyTypeId);
			if (existingOwner !== void 0) throw new Error(`memory Strategy extension slot conflict: ${strategyTypeId}/${slot} (${existingOwner}, ${extension.instanceKey})`);
			slotMap.set(strategyTypeId, extension.instanceKey);
			if (!firstBySlot.has(slot)) firstBySlot.set(slot, extension.instanceKey);
		}
	}
}
function validatePluginDescriptorOwnership(plugin, owned) {
	if (owned === void 0 || owned.length === 0) throw new Error(`memory plugin descriptor has no contribution: ${plugin.instanceKey}`);
	const declaredRoles = plugin.descriptor.roles;
	let checkedSource = false;
	let checkedStrategy = false;
	let checkedExtension = false;
	for (let i = 0; i < owned.length; i++) {
		const contribution = owned[i];
		if (contribution.provenance.packageName !== plugin.descriptor.packageName) throw new Error(`memory plugin descriptor package does not match an owned contribution: ${plugin.instanceKey}`);
		const role = contribution.kind;
		if (role === "source") {
			if (!checkedSource) {
				checkedSource = true;
				if (!declaredRoles.includes("source")) throw new Error(`memory plugin descriptor does not declare active role: source (${plugin.instanceKey})`);
			}
		} else if (role === "strategy") {
			if (!checkedStrategy) {
				checkedStrategy = true;
				if (!declaredRoles.includes("strategy")) throw new Error(`memory plugin descriptor does not declare active role: strategy (${plugin.instanceKey})`);
			}
		} else if (!checkedExtension) {
			checkedExtension = true;
			if (!declaredRoles.includes("strategy-extension")) throw new Error(`memory plugin descriptor does not declare active role: strategy-extension (${plugin.instanceKey})`);
		}
	}
}
function validateMemoryPluginGraph(plugins, implicitCapabilities = []) {
	const providers = /* @__PURE__ */ new Map();
	for (const capability of implicitCapabilities) providers.set(capability, []);
	for (const plugin of plugins) for (const capability of plugin.descriptor.provides) {
		let values = providers.get(capability.id);
		if (values === void 0) {
			values = [];
			providers.set(capability.id, values);
		}
		values.push({
			plugin,
			exclusive: capability.exclusive === true
		});
	}
	for (const [capability, values] of providers) if (values.length > 1 && values.some((value) => value.exclusive)) throw new Error(`memory plugin capability conflict: ${capability} (${values.map((value) => value.plugin.descriptor.packageName).join(", ")})`);
	for (const plugin of plugins) for (const requirement of plugin.descriptor.requires ?? []) if (!providers.has(requirement)) throw new Error(`memory plugin dependency unavailable: ${plugin.descriptor.packageName} requires ${requirement}`);
}
function captureMemoryContributionSnapshot(snapshot) {
	if (CAPTURED_SNAPSHOTS.has(snapshot)) return snapshot;
	if (!Number.isInteger(snapshot.revision) || snapshot.revision < 0) throw new Error("memory contribution revision must be a non-negative integer");
	const sources = snapshot.sources.map(captureInstalledSource);
	const strategies = snapshot.strategies.map(captureInstalledStrategy);
	const extensions = (snapshot.strategyExtensions ?? []).map(captureInstalledExtension);
	if (extensions.length > 1) extensions.sort((a, b) => a.instanceKey.localeCompare(b.instanceKey));
	const plugins = (snapshot.plugins ?? []).map(captureInstalledPlugin);
	if (plugins.length > 1) plugins.sort((a, b) => a.instanceKey.localeCompare(b.instanceKey));
	validateExtensionSlotOwners(extensions);
	const keys = /* @__PURE__ */ new Set();
	const byEntryId = plugins.length === 0 ? void 0 : /* @__PURE__ */ new Map();
	const registerContribution = (contribution) => {
		if (keys.has(contribution.instanceKey)) throw new Error(`memory contribution instanceKey is duplicated: ${contribution.instanceKey}`);
		keys.add(contribution.instanceKey);
		if (byEntryId !== void 0) {
			let bucket = byEntryId.get(contribution.provenance.entryId);
			if (bucket === void 0) {
				bucket = [];
				byEntryId.set(contribution.provenance.entryId, bucket);
			}
			bucket.push(contribution);
		}
	};
	for (let i = 0; i < sources.length; i++) registerContribution(sources[i]);
	for (let i = 0; i < strategies.length; i++) registerContribution(strategies[i]);
	for (let i = 0; i < extensions.length; i++) registerContribution(extensions[i]);
	if (plugins.length > 0) {
		const pluginKeys = /* @__PURE__ */ new Set();
		for (let i = 0; i < plugins.length; i++) {
			const plugin = plugins[i];
			if (pluginKeys.has(plugin.instanceKey)) throw new Error(`memory plugin instanceKey is duplicated: ${plugin.instanceKey}`);
			pluginKeys.add(plugin.instanceKey);
			validatePluginDescriptorOwnership(plugin, byEntryId.get(plugin.provenance.entryId));
		}
	}
	const captured = Object.freeze({
		revision: snapshot.revision,
		sources: Object.freeze(sources),
		strategies: Object.freeze(strategies),
		...extensions.length === 0 ? {} : { strategyExtensions: Object.freeze(extensions) },
		...plugins.length === 0 ? {} : { plugins: Object.freeze(plugins) }
	});
	CAPTURED_SNAPSHOTS.add(captured);
	return captured;
}
function selectStrategy(strategies, options) {
	if (options.strategyInstanceKey !== void 0) {
		const key = instanceKey(options.strategyInstanceKey, "strategy");
		const selected = strategies.find((strategy) => strategy.instanceKey === key);
		if (selected === void 0) throw new Error(`selected memory Strategy instance is unavailable: ${key}`);
		return selected;
	}
	if (options.strategyTypeId !== void 0) {
		const type = id(options.strategyTypeId, "selected memory Strategy typeId");
		const matches = strategies.filter((strategy) => strategy.definition.manifest.typeId === type);
		if (matches.length === 0 && options.strategyFallback === "sole-strategy" && strategies.length === 1) return strategies[0];
		if (matches.length === 0) throw new Error(`selected memory Strategy type is unavailable: ${type}`);
		if (matches.length > 1) throw new Error(`selected memory Strategy type is ambiguous: ${type}`);
		return matches[0];
	}
	if (strategies.length !== 1) throw new Error(`exactly one memory Strategy must be selected; found ${strategies.length}`);
	return strategies[0];
}
function normalizeBudget(value) {
	if (validatedFrozenSpan(value) !== void 0) {
		if (Number.isInteger(value.maxProjectionCharacters) && value.maxProjectionCharacters >= 1 && value.maxProjectionCharacters <= 1e7 && Number.isInteger(value.maxRoutes) && value.maxRoutes >= 1 && value.maxRoutes <= 1e4 && Number.isInteger(value.maxActions) && value.maxActions >= 1 && value.maxActions <= 1e4 && Number.isInteger(value.maxEvidenceResults) && value.maxEvidenceResults >= 1 && value.maxEvidenceResults <= 1e4 && Number.isInteger(value.maxEvidenceCharacters) && value.maxEvidenceCharacters >= 1 && value.maxEvidenceCharacters <= 1e7) return value;
	}
	return markValidatedFrozenJson({
		maxProjectionCharacters: positiveInteger(value.maxProjectionCharacters, "memory View maxProjectionCharacters", 1e7),
		maxRoutes: positiveInteger(value.maxRoutes, "memory View maxRoutes", 1e4),
		maxActions: positiveInteger(value.maxActions, "memory View maxActions", 1e4),
		maxEvidenceResults: positiveInteger(value.maxEvidenceResults, "memory View maxEvidenceResults", 1e4),
		maxEvidenceCharacters: positiveInteger(value.maxEvidenceCharacters, "memory View maxEvidenceCharacters", 1e7)
	}, 1);
}
function unavailableReason(hints) {
	if (typeof hints !== "object" || hints === null || Array.isArray(hints)) return void 0;
	const value = hints.reason;
	return typeof value === "string" && value.trim() !== "" ? value.trim() : void 0;
}
function unavailableManagementError(prefix, sourceInstanceKey, scope, facts, diagnostics, failure) {
	if (diagnostics.length > 0) return new Error(`${prefix}: ${sourceInstanceKey}; ${diagnostics[0].message}`, failure === void 0 ? void 0 : { cause: failure });
	const reason = unavailableReason(facts.hints);
	if (reason === "workspace-unavailable" && typeof scope.workspaceId === "string" && scope.workspaceId.trim() !== "") return /* @__PURE__ */ new Error(`${prefix}: ${sourceInstanceKey} (workspace-unavailable: ${scope.workspaceId})`);
	return /* @__PURE__ */ new Error(reason === void 0 ? `${prefix}: ${sourceInstanceKey}` : `${prefix}: ${sourceInstanceKey} (${reason})`);
}
function normalizeFacts(source, facts) {
	const installed = source.installed;
	const manifest = installed.definition.manifest;
	if (facts.sourceInstanceKey !== installed.instanceKey) throw new Error(`memory Source facts instance mismatch: ${facts.sourceInstanceKey} != ${installed.instanceKey}`);
	if (facts.sourceTypeId !== manifest.typeId) throw new Error(`memory Source facts type mismatch: ${facts.sourceTypeId} != ${manifest.typeId}`);
	if (facts.role !== manifest.role) throw new Error(`memory Source facts role mismatch: ${facts.role} != ${manifest.role}`);
	if (facts.availability !== "ready" && facts.availability !== "degraded" && facts.availability !== "unavailable") throw new Error(`unsupported memory Source availability: ${String(facts.availability)}`);
	const capabilities = markValidatedFrozenJson(validateCapabilities(facts.capabilities, `memory Source facts capability for ${installed.instanceKey}`), capabilitiesSpan(facts.capabilities.length));
	for (let i = 0; i < capabilities.length; i++) {
		const capability = capabilities[i];
		if (!source.allowedCapabilities.has(capability)) throw new Error(`memory Source facts expand manifest capability: ${installed.instanceKey}/${capability}`);
	}
	const rawRouteIds = uniqueIds(facts.routeIds, `memory Source facts route id for ${installed.instanceKey}`);
	for (let i = 0; i < rawRouteIds.length; i++) {
		const routeId = rawRouteIds[i];
		if (!source.routesById.has(routeId)) throw new Error(`memory Source facts expose undeclared route: ${installed.instanceKey}/${routeId}`);
	}
	const routeIds = markValidatedFrozenJson(rawRouteIds, capabilitiesSpan(rawRouteIds.length));
	const rawActionIds = uniqueIds(facts.actionIds, `memory Source facts action id for ${installed.instanceKey}`);
	for (let i = 0; i < rawActionIds.length; i++) {
		const actionId = rawActionIds[i];
		if (!source.actionsById.has(actionId)) throw new Error(`memory Source facts expose undeclared action: ${installed.instanceKey}/${actionId}`);
	}
	const actionIds = markValidatedFrozenJson(rawActionIds, capabilitiesSpan(rawActionIds.length));
	const revision = requiredText(facts.revision, `memory Source facts revision for ${installed.instanceKey}`, 500);
	const hints = facts.hints === void 0 ? void 0 : jsonClone(facts.hints, `memory Source facts for ${installed.instanceKey}`);
	const maxChildSpan = Math.max(capabilities.length > 0 ? 1 : 0, routeIds.length > 0 ? 1 : 0, actionIds.length > 0 ? 1 : 0, hints === void 0 ? 0 : validatedFrozenSpan(hints) ?? 0);
	return markValidatedFrozenJson({
		sourceInstanceKey: installed.instanceKey,
		sourceTypeId: manifest.typeId,
		role: manifest.role,
		availability: facts.availability,
		revision,
		capabilities,
		routeIds,
		actionIds,
		...hints === void 0 ? {} : { hints }
	}, 1 + maxChildSpan);
}
function capabilitiesSpan(length) {
	return length === 0 ? 0 : 1;
}
function normalizeViewSpec(value, strategy, supportsAnyRole, supportedRoleSet, availableByKey, budget) {
	if (value.strategyTypeId !== strategy.definition.manifest.typeId) throw new Error("memory ViewSpec strategyTypeId does not match the selected Strategy");
	const maxSources = Math.min(strategy.definition.manifest.maxSources, availableByKey.size);
	if (!Array.isArray(value.sources) || value.sources.length > maxSources) throw new Error(`memory Strategy selected too many Sources (max ${maxSources})`);
	const seen = /* @__PURE__ */ new Set();
	let routes = 0;
	let actions = 0;
	const normalizedSources = [];
	for (let i = 0; i < value.sources.length; i++) {
		const source = value.sources[i];
		const key = instanceKey(source.sourceInstanceKey, "source");
		if (seen.has(key)) throw new Error(`memory Strategy selected Source twice: ${key}`);
		seen.add(key);
		const record = availableByKey.get(key);
		if (record === void 0) throw new Error(`memory Strategy selected unavailable Source: ${key}`);
		const sourceFacts = record.descriptor;
		if (!supportsAnyRole && !supportedRoleSet.has(sourceFacts.role)) throw new Error(`memory Strategy selected an unsupported Source role: ${sourceFacts.role}`);
		if (source.required !== void 0 && typeof source.required !== "boolean") throw new Error(`memory Source requirement must be boolean: ${key}`);
		if (sourceFacts.availability === "unavailable") {
			if (source.required === false) continue;
			throw new Error(`memory Strategy selected unavailable required Source runtime: ${key}`);
		}
		const routeIds = uniqueIds(source.routeIds ?? [], `memory ViewSpec route id for ${key}`);
		for (let r = 0; r < routeIds.length; r++) {
			const routeId = routeIds[r];
			if (!record.routeIdSet.has(routeId)) throw new Error(`memory Strategy selected unavailable route: ${key}/${routeId}`);
		}
		const actionIds = uniqueIds(source.actionIds ?? [], `memory ViewSpec action id for ${key}`);
		for (let a = 0; a < actionIds.length; a++) {
			const actionId = actionIds[a];
			if (!record.actionIdSet.has(actionId)) throw new Error(`memory Strategy selected unavailable action: ${key}/${actionId}`);
		}
		routes += routeIds.length;
		actions += actionIds.length;
		if (source.projection !== void 0 && !record.canProject) throw new Error(`memory Strategy selected unavailable projection: ${key}`);
		let projection;
		if (source.projection !== void 0) {
			const mode = source.projection.mode;
			if (mode !== "eager" && mode !== "routed") throw new Error(`unsupported memory projection mode: ${String(mode)}`);
			projection = markValidatedFrozenJson({
				mode,
				maxCharacters: Math.min(positiveInteger(source.projection.maxCharacters, `memory projection budget for ${key}`, 1e7), budget.maxProjectionCharacters)
			}, 1);
		}
		markValidatedFrozenJson(routeIds, capabilitiesSpan(routeIds.length));
		markValidatedFrozenJson(actionIds, capabilitiesSpan(actionIds.length));
		normalizedSources.push(markValidatedFrozenJson({
			sourceInstanceKey: key,
			required: source.required !== false,
			...projection === void 0 ? {} : { projection },
			routeIds,
			actionIds
		}, 2));
	}
	if (routes > Math.min(strategy.definition.manifest.maxRoutes, budget.maxRoutes)) throw new Error("memory Strategy selected too many Routes");
	if (actions > Math.min(strategy.definition.manifest.maxActions, budget.maxActions)) throw new Error("memory Strategy selected too many ActionOffers");
	let guidance;
	if (value.guidance !== void 0) {
		const input = jsonClone(value.guidance, "Strategy guidance");
		if (input === null || typeof input !== "object" || Array.isArray(input)) throw new Error("Strategy guidance must be an object");
		const builtGuidance = {};
		for (const key of ["system", "routing"]) if (input[key] !== void 0) builtGuidance[key] = requiredText(input[key], "Strategy guidance " + key, 16384);
		let span = 1;
		if (input.reminders !== void 0) {
			if (input.reminders === null || typeof input.reminders !== "object" || Array.isArray(input.reminders)) throw new Error("Strategy guidance reminders must be an object");
			const reminders = {};
			for (const key of [
				"read",
				"write",
				"both"
			]) if (input.reminders[key] !== void 0) reminders[key] = requiredText(input.reminders[key], "Strategy reminder " + key, 16384);
			builtGuidance.reminders = markValidatedFrozenJson(reminders, 1);
			span = 2;
		}
		guidance = markValidatedFrozenJson(builtGuidance, span);
	}
	const diagnostics = value.diagnostics === void 0 ? void 0 : normalizeSpecDiagnostics(value.diagnostics);
	Object.freeze(normalizedSources);
	return Object.freeze({
		strategyTypeId: value.strategyTypeId,
		sources: normalizedSources,
		explanation: requiredText(value.explanation, "memory ViewSpec explanation", 4e3),
		...guidance === void 0 ? {} : { guidance },
		...diagnostics === void 0 ? {} : { diagnostics }
	});
}
const MAX_SPEC_DIAGNOSTICS = 32;
function normalizeSpecDiagnostics(value) {
	if (!Array.isArray(value)) throw new Error("memory ViewSpec diagnostics must be an array");
	if (value.length > MAX_SPEC_DIAGNOSTICS) throw new Error(`memory ViewSpec diagnostics must be at most ${MAX_SPEC_DIAGNOSTICS} entries`);
	const out = value.map((diagnostic) => {
		const input = jsonClone(diagnostic, "memory ViewSpec diagnostic");
		if (input === null || typeof input !== "object" || Array.isArray(input)) throw new Error("memory ViewSpec diagnostic must be an object");
		const entry = input;
		const contributionInstanceKey = entry.contributionInstanceKey === void 0 ? void 0 : requiredText(entry.contributionInstanceKey, "memory ViewSpec diagnostic contributionInstanceKey", 300);
		return markValidatedFrozenJson({
			code: id(entry.code, "memory ViewSpec diagnostic code"),
			message: requiredText(entry.message, "memory ViewSpec diagnostic message", 1e3),
			...contributionInstanceKey === void 0 ? {} : { contributionInstanceKey }
		}, 1);
	});
	return markValidatedFrozenJson(out, out.length === 0 ? 0 : 2);
}
function normalizeContribution(source, spec, facts, value) {
	const fragments = value.fragments.map((fragment, index) => {
		if (fragment.sourceInstanceKey !== source.installed.instanceKey) throw new Error(`memory View fragment Source mismatch: ${fragment.sourceInstanceKey}`);
		if (spec.projection === void 0) throw new Error(`memory Source returned projection without a Strategy request: ${source.installed.instanceKey}`);
		if (fragment.mode !== spec.projection.mode) throw new Error(`memory View fragment mode mismatch: ${source.installed.instanceKey}`);
		const text = typeof fragment.text === "string" ? fragment.text : "";
		if (text.length > spec.projection.maxCharacters) throw new Error(`memory View fragment exceeds Source projection budget: ${source.installed.instanceKey}`);
		return jsonClone({
			...fragment,
			id: requiredText(fragment.id, `memory View fragment id ${index}`, 300),
			text,
			revision: requiredText(fragment.revision, "memory View fragment revision", 500)
		}, `memory View fragment for ${source.installed.instanceKey}`);
	});
	let readGrant;
	if (value.readGrant !== void 0) {
		const grant = value.readGrant;
		if (grant.sourceInstanceKey !== source.installed.instanceKey) throw new Error(`memory ReadGrant Source mismatch: ${grant.sourceInstanceKey}`);
		if (grant.consistency !== source.installed.definition.manifest.consistency) throw new Error(`memory ReadGrant consistency expands Source manifest: ${source.installed.instanceKey}`);
		readGrant = jsonClone({
			...grant,
			id: requiredText(grant.id, "memory ReadGrant id", 300),
			schema: requiredText(grant.schema, "memory ReadGrant schema", 300),
			revision: requiredText(grant.revision, "memory ReadGrant revision", 500)
		}, `memory ReadGrant for ${source.installed.instanceKey}`);
	}
	if ((spec.routeIds?.length ?? 0) > 0 && readGrant === void 0) throw new Error(`memory Source did not return a ReadGrant for selected Routes: ${source.installed.instanceKey}`);
	let presentation;
	if (value.presentation !== void 0) {
		const label = `memory Source presentation for ${source.installed.instanceKey}`;
		const visibleItems = value.presentation.visibleItems;
		const totalItems = value.presentation.totalItems;
		if (!Number.isSafeInteger(visibleItems) || visibleItems < 0 || visibleItems > 1e9) throw new Error(`${label} visibleItems must be a non-negative safe integer`);
		if (totalItems !== void 0 && (!Number.isSafeInteger(totalItems) || totalItems < visibleItems || totalItems > 1e9)) throw new Error(`${label} totalItems must be a safe integer no smaller than visibleItems`);
		const sourceItems = value.presentation.items ?? [];
		if (!Array.isArray(sourceItems) || sourceItems.length > 24 || sourceItems.length > visibleItems) throw new Error(`${label} items must be a preview of at most 24 visible items`);
		const seen = /* @__PURE__ */ new Set();
		const items = sourceItems.map((item, index) => {
			const itemId = requiredText(item.id, `${label} item id ${index}`, 300);
			if (seen.has(itemId)) throw new Error(`${label} item id is duplicated: ${itemId}`);
			seen.add(itemId);
			return markValidatedFrozenJson({
				id: itemId,
				title: requiredText(item.title, `${label} item title ${index}`, 160),
				...item.excerpt === void 0 ? {} : { excerpt: requiredText(item.excerpt, `${label} item excerpt ${index}`, 600) }
			}, 1);
		});
		if (items.length > 0) markValidatedFrozenJson(items, 2);
		presentation = markValidatedFrozenJson({
			visibleItems,
			...totalItems === void 0 ? {} : { totalItems },
			...items.length === 0 ? {} : { items }
		}, items.length === 0 ? 1 : 3);
	}
	if (facts.availability === "unavailable" && (fragments.length > 0 || readGrant !== void 0 || presentation !== void 0)) throw new Error(`unavailable memory Source returned a View contribution: ${source.installed.instanceKey}`);
	Object.freeze(fragments);
	return Object.freeze({
		fragments,
		...readGrant === void 0 ? {} : { readGrant },
		...presentation === void 0 ? {} : { presentation }
	});
}
function routeFor(source, routeId, grant, budget) {
	const manifest = source.routesById.get(routeId);
	if (manifest === void 0) throw new Error(`memory Source Route manifest disappeared: ${source.installed.instanceKey}/${routeId}`);
	const maxResults = Math.min(manifest.maxResults ?? budget.maxEvidenceResults, budget.maxEvidenceResults);
	const maxCharacters = Math.min(manifest.maxCharacters ?? budget.maxEvidenceCharacters, budget.maxEvidenceCharacters);
	const cacheKey = `${grant.id}\u0000${maxResults}\u0000${maxCharacters}`;
	const cached = source.routeCache.get(routeId);
	if (cached !== void 0 && cached.key === cacheKey) return cached.route;
	const schemaSpan = validatedFrozenSpan(manifest.inputSchema) ?? 0;
	const route = markValidatedFrozenJson({
		id: `${source.installed.instanceKey}/${routeId}`,
		sourceInstanceKey: source.installed.instanceKey,
		sourceRouteId: routeId,
		description: manifest.description,
		capability: manifest.capability,
		inputSchema: manifest.inputSchema,
		readGrantId: grant.id,
		maxCalls: manifest.maxCalls,
		maxResults,
		maxCharacters
	}, 1 + schemaSpan);
	source.routeCache.set(routeId, {
		key: cacheKey,
		route
	});
	return route;
}
function actionFor(source, actionId) {
	const offer = source.actionOffersById.get(actionId);
	if (offer === void 0) throw new Error(`memory Source Action manifest disappeared: ${source.installed.instanceKey}/${actionId}`);
	return offer;
}
function enumCanonicalSet(candidates) {
	if (Object.isFrozen(candidates)) {
		const cached = ENUM_CANONICAL_CACHE.get(candidates);
		if (cached !== void 0) return cached;
		const built = /* @__PURE__ */ new Set();
		for (let i = 0; i < candidates.length; i++) built.add(canonicalMemoryJson(candidates[i]));
		ENUM_CANONICAL_CACHE.set(candidates, built);
		return built;
	}
	const built = /* @__PURE__ */ new Set();
	for (let i = 0; i < candidates.length; i++) built.add(canonicalMemoryJson(candidates[i]));
	return built;
}
function assertInputSchema(schemaValue, value, label) {
	if (typeof schemaValue !== "object" || schemaValue === null || Array.isArray(schemaValue)) return;
	const schema = schemaValue;
	const expected = schema.type;
	if (expected === "object") {
		if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${label} must be an object`);
		const record = value;
		if (Array.isArray(schema.required)) for (let i = 0; i < schema.required.length; i++) {
			const key = schema.required[i];
			if (typeof key === "string" && !(key in record)) throw new Error(`${label} is missing required property: ${key}`);
		}
		const properties = typeof schema.properties === "object" && schema.properties !== null && !Array.isArray(schema.properties) ? schema.properties : {};
		if (schema.additionalProperties === false) {
			for (const key of Object.keys(record)) if (!(key in properties)) throw new Error(`${label} contains unsupported property: ${key}`);
		}
		for (const [key, propertySchema] of Object.entries(properties)) if (key in record) assertInputSchema(propertySchema, record[key], `${label}.${key}`);
	} else if (expected === "string" && typeof value !== "string") throw new Error(`${label} must be a string`);
	else if ((expected === "number" || expected === "integer") && (typeof value !== "number" || !Number.isFinite(value) || expected === "integer" && !Number.isInteger(value))) throw new Error(`${label} must be ${expected}`);
	else if (expected === "boolean" && typeof value !== "boolean") throw new Error(`${label} must be a boolean`);
	else if (expected === "array") {
		if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
		if (schema.items !== void 0) for (let index = 0; index < value.length; index++) assertInputSchema(schema.items, value[index], `${label}[${index}]`);
	}
	if (Array.isArray(schema.enum)) {
		if (!enumCanonicalSet(schema.enum).has(canonicalMemoryJson(value))) throw new Error(`${label} is not an allowed value`);
	}
}
function normalizeEvidence(value, view, route, budget, now) {
	if (value.viewId !== view.id || value.routeId !== route.id || value.sourceInstanceKey !== route.sourceInstanceKey) throw new Error("memory Evidence is not bound to the requested View Route");
	const resultLimit = Math.min(route.maxResults ?? budget.maxEvidenceResults, budget.maxEvidenceResults);
	const characterLimit = Math.min(route.maxCharacters ?? budget.maxEvidenceCharacters, budget.maxEvidenceCharacters);
	const items = [];
	let characters = 0;
	let truncated = value.truncated || value.items.length > resultLimit;
	for (const item of value.items) {
		if (items.length >= resultLimit) break;
		if (typeof item.text !== "string") throw new Error("memory Evidence item text must be a string");
		if (item.score !== void 0 && !Number.isFinite(item.score)) throw new Error("memory Evidence score must be finite");
		const text = item.text;
		if (characters + text.length > characterLimit) {
			truncated = true;
			continue;
		}
		items.push(jsonClone({
			...item,
			id: requiredText(item.id, "memory Evidence item id", 500),
			text
		}, "memory Evidence item"));
		characters += text.length;
	}
	return jsonClone({
		...value,
		id: requiredText(value.id, "memory Evidence id", 500),
		observedAt: typeof value.observedAt === "string" && value.observedAt.trim() !== "" ? value.observedAt : now().toISOString(),
		items,
		truncated,
		...value.unavailable === void 0 ? {} : { unavailable: requiredText(value.unavailable, "memory Evidence unavailable reason", 2e3) }
	}, "memory Evidence");
}
var MemoryCompositionGeneration = class {
	id;
	report;
	strategy;
	extensions;
	supportsAnyRole;
	supportedRoleSet;
	sources;
	sourceList;
	permissions = /* @__PURE__ */ new Map();
	now;
	routeCalls = /* @__PURE__ */ new WeakMap();
	strategyTurns = /* @__PURE__ */ new WeakMap();
	sourceContexts = /* @__PURE__ */ new WeakMap();
	sourceTimeoutMs;
	disposed = false;
	constructor(snapshotValue, options = {}) {
		const snapshot = captureMemoryContributionSnapshot(snapshotValue);
		if (snapshot.sources.length === 0) throw new Error("memory composition requires at least one Source");
		if (snapshot.strategies.length === 0) throw new Error("memory composition requires a Strategy");
		validateMemoryPluginGraph(snapshot.plugins ?? [], [
			...snapshot.sources.length === 0 ? [] : ["source"],
			...snapshot.sources.map((source) => `source.${source.definition.manifest.role}`),
			...snapshot.strategies.length === 0 ? [] : ["strategy"]
		]);
		this.strategy = selectStrategy(snapshot.strategies, options);
		const strategyManifest = this.strategy.definition.manifest;
		this.supportsAnyRole = strategyManifest.supportedSourceRoles.includes("*");
		this.supportedRoleSet = new Set(strategyManifest.supportedSourceRoles);
		const extensionSlotSet = new Set(strategyManifest.extensionSlots ?? []);
		this.extensions = (snapshot.strategyExtensions ?? []).filter((extension) => extension.definition.manifest.strategyTypeId === strategyManifest.typeId || extension.definition.manifest.strategyTypeId === "*" && extensionSlotSet.has(extension.definition.manifest.slot));
		for (const extension of this.extensions) {
			const slot = extension.definition.manifest.slot;
			if (!extensionSlotSet.has(slot)) throw new Error(`memory Strategy does not support extension slot: ${slot} (${extension.instanceKey})`);
		}
		const activeExtensionSet = new Set(this.extensions);
		this.now = options.now ?? (() => /* @__PURE__ */ new Date());
		this.sourceTimeoutMs = positiveInteger(options.sourceTimeoutMs ?? 1e4, "memory Source timeoutMs", 3e5);
		const configurations = /* @__PURE__ */ new Map();
		const created = /* @__PURE__ */ new Map();
		try {
			for (const installed of snapshot.sources) {
				const configuration = jsonClone(options.sourceConfiguration?.(installed, strategyManifest.typeId) ?? {}, "Source configuration");
				configurations.set(installed.instanceKey, configuration);
				const capabilities = options.sourceCapabilities?.(installed);
				let permissionSet;
				if (capabilities !== void 0) {
					const frozenPermissions = markValidatedFrozenJson([...capabilities], capabilitiesSpan(capabilities.length));
					this.permissions.set(installed.instanceKey, frozenPermissions);
					permissionSet = new Set(frozenPermissions);
				}
				const runtime = installed.definition.create({
					sourceInstanceKey: installed.instanceKey,
					provenance: installed.provenance,
					configuration
				});
				if (typeof runtime !== "object" || runtime === null || typeof runtime.facts !== "function" || typeof runtime.project !== "function") throw new Error(`memory Source factory returned an invalid runtime: ${installed.instanceKey}`);
				const manifest = installed.definition.manifest;
				const routesById = /* @__PURE__ */ new Map();
				for (const route of manifest.routes ?? []) routesById.set(route.id, route);
				const actionsById = /* @__PURE__ */ new Map();
				const actionOffersById = /* @__PURE__ */ new Map();
				for (const action of manifest.actions ?? []) {
					actionsById.set(action.id, action);
					const schemaSpan = validatedFrozenSpan(action.inputSchema) ?? 0;
					actionOffersById.set(action.id, markValidatedFrozenJson({
						id: `${installed.instanceKey}/${action.id}`,
						sourceInstanceKey: installed.instanceKey,
						sourceActionId: action.id,
						description: action.description,
						capability: action.capability,
						inputSchema: action.inputSchema,
						...action.authority === void 0 ? {} : { authority: action.authority }
					}, 1 + schemaSpan));
				}
				created.set(installed.instanceKey, {
					installed,
					runtime,
					allowedCapabilities: new Set(manifest.capabilities),
					routesById,
					actionsById,
					actionOffersById,
					routeCache: /* @__PURE__ */ new Map(),
					permissionSet
				});
			}
		} catch (error) {
			for (const source of [...created.values()].reverse()) source.runtime.dispose?.();
			throw error;
		}
		this.sources = created;
		this.sourceList = [...created.values()];
		const generationInput = {
			contributionRevision: snapshot.revision,
			sourceTimeoutMs: this.sourceTimeoutMs,
			strategy: {
				instanceKey: this.strategy.instanceKey,
				manifest: this.strategy.definition.manifest,
				provenance: this.strategy.provenance
			},
			...this.extensions.length === 0 ? {} : { strategyExtensions: this.extensions.map((extension) => ({
				instanceKey: extension.instanceKey,
				manifest: extension.definition.manifest,
				provenance: extension.provenance
			})) },
			sources: snapshot.sources.map((source) => ({
				instanceKey: source.instanceKey,
				manifest: source.definition.manifest,
				provenance: source.provenance,
				effectiveDigest: source.effectiveDigest ?? null,
				configuration: configurations.get(source.instanceKey),
				permissions: this.permissions.get(source.instanceKey) ?? null
			}))
		};
		this.id = `generation:${digest(generationInput)}`;
		this.report = deepFreeze({
			state: "ready",
			contributionRevision: snapshot.revision,
			generationId: this.id,
			strategyInstanceKey: this.strategy.instanceKey,
			...this.extensions.length === 0 ? {} : { strategyExtensionInstanceKeys: this.extensions.map((extension) => extension.instanceKey) },
			sourceInstanceKeys: [...this.sources.keys()],
			diagnostics: [...options.strategyTypeId === void 0 || strategyManifest.typeId === options.strategyTypeId ? [] : [{
				code: "strategy-fallback",
				contributionInstanceKey: this.strategy.instanceKey,
				message: `Selected Strategy ${options.strategyTypeId} is unavailable; composing with the only installed Strategy ${strategyManifest.typeId}.`
			}], ...(snapshot.strategyExtensions ?? []).filter((extension) => !activeExtensionSet.has(extension)).map((extension) => ({
				code: "strategy-extension-inactive",
				contributionInstanceKey: extension.instanceKey,
				message: extension.definition.manifest.strategyTypeId === "*" ? `Selected Strategy ${strategyManifest.typeId} does not accept the ${extension.definition.manifest.slot} slot.` : `Strategy extension targets ${extension.definition.manifest.strategyTypeId}; selected Strategy is ${strategyManifest.typeId}.`
			}))]
		});
	}
	async compose(requestValue, signal) {
		signal?.throwIfAborted();
		const controller = new AbortController();
		setMaxListeners(0, controller.signal);
		const abort = () => controller.abort(signal.reason);
		signal?.addEventListener("abort", abort, { once: true });
		try {
			return await this.composeView(requestValue, controller.signal);
		} finally {
			controller.abort();
			signal?.removeEventListener("abort", abort);
		}
	}
	async sourceFacts(source, request, diagnostics, signal, failures) {
		let value;
		try {
			value = await readSource(source.installed.instanceKey, "facts", this.sourceTimeoutMs, (abort) => source.runtime.facts(request, abort), signal);
		} catch (error) {
			if (!(error instanceof SourceReadFailure)) throw error;
			diagnostics.push(error.diagnostic);
			failures?.push(error);
			return markValidatedFrozenJson({
				sourceInstanceKey: source.installed.instanceKey,
				sourceTypeId: source.installed.definition.manifest.typeId,
				role: source.installed.definition.manifest.role,
				availability: "unavailable",
				revision: "unavailable",
				capabilities: markValidatedFrozenJson([], 0),
				routeIds: markValidatedFrozenJson([], 0),
				actionIds: markValidatedFrozenJson([], 0)
			}, 1);
		}
		return normalizeFacts(source, value);
	}
	async composeView(requestValue, signal) {
		this.assertOpen();
		const request = jsonClone({
			...requestValue,
			scenario: requiredText(requestValue.scenario, "memory View scenario", 300),
			budget: normalizeBudget(requestValue.budget)
		}, "memory View request");
		const diagnostics = [];
		const failures = [];
		const availableRecords = await Promise.all(this.sourceList.map(async (source) => {
			const base = await this.sourceFacts(source, request, diagnostics, signal, failures);
			let capabilities = base.capabilities;
			let availability = base.availability;
			const permissionSet = source.permissionSet;
			if (permissionSet !== void 0) {
				const filtered = capabilities.filter((capability) => permissionSet.has(capability));
				capabilities = markValidatedFrozenJson(filtered, capabilitiesSpan(filtered.length));
				if (capabilities.length === 0) availability = "unavailable";
			}
			let routes;
			let actions;
			let routeIds;
			let actionIds;
			let routeIdSet;
			let actionIdSet;
			let canProject = false;
			if (availability === "unavailable") {
				routes = markValidatedFrozenJson([], 0);
				actions = markValidatedFrozenJson([], 0);
				routeIds = markValidatedFrozenJson([], 0);
				actionIds = markValidatedFrozenJson([], 0);
				routeIdSet = /* @__PURE__ */ new Set();
				actionIdSet = /* @__PURE__ */ new Set();
			} else {
				const capabilitySet = new Set(capabilities);
				canProject = capabilitySet.has("project");
				const rawRouteSet = new Set(base.routeIds);
				const rawActionSet = new Set(base.actionIds);
				const manifest = source.installed.definition.manifest;
				routes = [];
				routeIds = [];
				let maxRouteSpan = -1;
				for (const route of manifest.routes ?? []) if (rawRouteSet.has(route.id) && capabilitySet.has(route.capability)) {
					routes.push(route);
					routeIds.push(route.id);
					const sp = validatedFrozenSpan(route) ?? 1;
					if (sp > maxRouteSpan) maxRouteSpan = sp;
				}
				markValidatedFrozenJson(routes, maxRouteSpan < 0 ? 0 : 1 + maxRouteSpan);
				markValidatedFrozenJson(routeIds, capabilitiesSpan(routeIds.length));
				routeIdSet = new Set(routeIds);
				actions = [];
				actionIds = [];
				let maxActionSpan = -1;
				for (const action of manifest.actions ?? []) if (rawActionSet.has(action.id) && capabilitySet.has(action.capability)) {
					actions.push(action);
					actionIds.push(action.id);
					const sp = validatedFrozenSpan(action) ?? 1;
					if (sp > maxActionSpan) maxActionSpan = sp;
				}
				markValidatedFrozenJson(actions, maxActionSpan < 0 ? 0 : 1 + maxActionSpan);
				markValidatedFrozenJson(actionIds, capabilitiesSpan(actionIds.length));
				actionIdSet = new Set(actionIds);
			}
			const descriptorSpan = 1 + Math.max(validatedFrozenSpan(capabilities) ?? 0, validatedFrozenSpan(routes) ?? 0, validatedFrozenSpan(actions) ?? 0, validatedFrozenSpan(routeIds) ?? 0, validatedFrozenSpan(actionIds) ?? 0, base.hints === void 0 ? 0 : validatedFrozenSpan(base.hints) ?? 0);
			const descriptor = markValidatedFrozenJson({
				sourceInstanceKey: base.sourceInstanceKey,
				sourceTypeId: base.sourceTypeId,
				role: base.role,
				availability,
				revision: base.revision,
				capabilities,
				...base.hints === void 0 ? {} : { hints: base.hints },
				routes,
				actions,
				routeIds,
				actionIds
			}, descriptorSpan);
			return [source.installed.instanceKey, {
				descriptor,
				routeIdSet,
				actionIdSet,
				canProject
			}];
		}));
		signal.throwIfAborted();
		const availableByKey = new Map(availableRecords);
		const factsList = new Array(availableRecords.length);
		for (let i = 0; i < availableRecords.length; i++) factsList[i] = availableRecords[i][1].descriptor;
		Object.freeze(factsList);
		let contributions = EMPTY_CONTRIBUTIONS;
		let replayedContributions = EMPTY_CONTRIBUTIONS;
		let contributionCanonicals;
		if (this.extensions.length > 0) {
			const eligible = this.supportsAnyRole ? factsList : Object.freeze(factsList.filter((source) => this.supportedRoleSet.has(source.role)));
			const firstPass = this.evaluateExtensions(request, eligible);
			const secondPass = this.evaluateExtensions(request, eligible);
			for (let i = 0; i < firstPass.canonicals.length; i++) if (firstPass.canonicals[i] !== secondPass.canonicals[i]) throw new Error(`memory Strategy extensions are not deterministic: ${this.extensions.map((extension) => extension.instanceKey).join(", ")}`);
			contributions = firstPass.contributions;
			replayedContributions = secondPass.contributions;
			contributionCanonicals = firstPass.canonicals;
		}
		const proposed = this.strategy.definition.compose(request, factsList, contributions);
		const replayed = this.strategy.definition.compose(request, factsList, replayedContributions);
		if (canonicalMemoryJson(proposed, "memory ViewSpec") !== canonicalMemoryJson(replayed, "replayed memory ViewSpec")) throw new Error(`memory Strategy is not deterministic: ${this.strategy.instanceKey}`);
		let spec;
		try {
			spec = normalizeViewSpec(proposed, this.strategy, this.supportsAnyRole, this.supportedRoleSet, availableByKey, request.budget);
		} catch (error) {
			if (diagnostics.length === 0) throw error;
			throw new Error(`${error instanceof Error ? error.message : "Memory View rejected"}; ${diagnostics.map((item) => item.message).sort().join("; ")}`, failures.length === 0 ? void 0 : { cause: failures[0] });
		}
		const projection = [];
		const grants = [];
		const grantIds = /* @__PURE__ */ new Set();
		const routes = [];
		const actions = [];
		const sourcePresentations = [];
		let projectionCharacters = 0;
		const projected = await Promise.all(spec.sources.map(async (sourceSpec) => {
			const source = this.sources.get(sourceSpec.sourceInstanceKey);
			const sourceFacts = availableByKey.get(sourceSpec.sourceInstanceKey).descriptor;
			let value;
			try {
				value = await readSource(source.installed.instanceKey, "project", this.sourceTimeoutMs, (abort) => source.runtime.project({
					scope: request.scope,
					sourceInstanceKey: source.installed.instanceKey,
					expectedRevision: sourceFacts.revision,
					includeProjection: sourceSpec.projection !== void 0,
					mode: sourceSpec.projection?.mode ?? "routed",
					maxCharacters: sourceSpec.projection?.maxCharacters ?? 1
				}, abort), signal);
			} catch (error) {
				if (!(error instanceof SourceReadFailure) || sourceSpec.required !== false) throw error;
				diagnostics.push(error.diagnostic);
				return null;
			}
			return {
				source,
				sourceSpec,
				contribution: normalizeContribution(source, sourceSpec, sourceFacts, value)
			};
		}));
		signal.throwIfAborted();
		let singleConsistencyMode;
		let mixedConsistency = false;
		let successfulCount = 0;
		for (let i = 0; i < projected.length; i++) {
			const entry = projected[i];
			if (entry === null || entry === void 0) continue;
			successfulCount += 1;
			const { source, sourceSpec, contribution } = entry;
			const mode = source.installed.definition.manifest.consistency;
			if (singleConsistencyMode === void 0) singleConsistencyMode = mode;
			else if (singleConsistencyMode !== mode) mixedConsistency = true;
			for (let f = 0; f < contribution.fragments.length; f++) {
				const fragment = contribution.fragments[f];
				projectionCharacters += fragment.text.length;
				if (projectionCharacters > request.budget.maxProjectionCharacters) throw new Error("memory View projection exceeds the root-turn budget");
				projection.push(fragment);
			}
			if (contribution.readGrant !== void 0) {
				const grant = contribution.readGrant;
				if (grantIds.has(grant.id)) throw new Error(`memory ReadGrant id is duplicated: ${grant.id}`);
				grantIds.add(grant.id);
				grants.push(grant);
				const specRoutes = sourceSpec.routeIds;
				if (specRoutes !== void 0) for (let r = 0; r < specRoutes.length; r++) routes.push(routeFor(source, specRoutes[r], grant, request.budget));
			}
			if (contribution.presentation !== void 0) {
				const presSpan = validatedFrozenSpan(contribution.presentation) ?? 1;
				sourcePresentations.push(markValidatedFrozenJson({
					sourceInstanceKey: source.installed.instanceKey,
					mode: sourceSpec.projection?.mode ?? "routed",
					...contribution.presentation
				}, presSpan));
			}
			const specActions = sourceSpec.actionIds;
			if (specActions !== void 0) for (let a = 0; a < specActions.length; a++) actions.push(actionFor(source, specActions[a]));
		}
		const sourceRevisions = {};
		for (let i = 0; i < availableRecords.length; i++) {
			const [key, record] = availableRecords[i];
			sourceRevisions[key] = record.descriptor.revision;
		}
		markValidatedFrozenJson(sourceRevisions, availableRecords.length === 0 ? 0 : 1);
		const consistency = markValidatedFrozenJson({
			mode: successfulCount === 1 || !mixedConsistency && singleConsistencyMode !== void 0 ? singleConsistencyMode : "mixed",
			sourceRevisions
		}, 2);
		Object.freeze(projection);
		Object.freeze(grants);
		Object.freeze(routes);
		Object.freeze(actions);
		if (sourcePresentations.length > 0) Object.freeze(sourcePresentations);
		let strategyExtensions;
		if (contributions.length > 0 && contributionCanonicals !== void 0) {
			const extEntries = contributions.map((item, idx) => markValidatedFrozenJson({
				instanceKey: item.instanceKey,
				typeId: item.typeId,
				slot: item.slot,
				digest: sha256Hex(contributionCanonicals[idx])
			}, 1));
			strategyExtensions = markValidatedFrozenJson(extEntries, 2);
		}
		const specDiagnostics = spec.diagnostics;
		let sortedDiagnostics;
		if (diagnostics.length > 0 || specDiagnostics !== void 0 && specDiagnostics.length > 0) {
			const combined = [...diagnostics.map((item) => validatedFrozenSpan(item) !== void 0 ? item : markValidatedFrozenJson({ ...item }, 1)), ...specDiagnostics ?? []];
			combined.sort((a, b) => (a.contributionInstanceKey ?? "").localeCompare(b.contributionInstanceKey ?? "") || a.code.localeCompare(b.code));
			sortedDiagnostics = markValidatedFrozenJson(combined, 2);
		}
		const body = {
			runtimeGeneration: this.id,
			strategyInstanceKey: this.strategy.instanceKey,
			strategyTypeId: this.strategy.definition.manifest.typeId,
			...strategyExtensions === void 0 ? {} : { strategyExtensions },
			scope: request.scope,
			projection,
			...sourcePresentations.length === 0 ? {} : { sourcePresentations },
			routes,
			readGrants: grants,
			actionOffers: actions,
			consistency,
			explanation: spec.explanation,
			...spec.guidance === void 0 ? {} : { guidance: spec.guidance },
			...sortedDiagnostics === void 0 ? {} : { diagnostics: sortedDiagnostics }
		};
		const viewDigest = digest(body);
		const view = Object.freeze({
			id: `view:${viewDigest}`,
			digest: viewDigest,
			createdAt: this.now().toISOString(),
			...body
		});
		VIEW_LOOKUP_INDEX.set(view, buildViewLookupIndex(routes, grants, actions));
		return view;
	}
	evaluateExtensions(request, eligible) {
		const contributions = new Array(this.extensions.length);
		const canonicals = new Array(this.extensions.length);
		for (let i = 0; i < this.extensions.length; i++) {
			const extension = this.extensions[i];
			const label = `memory Strategy extension ${extension.instanceKey}`;
			const value = jsonClone(extension.definition.contribute(request, eligible), label);
			const canonical = canonicalMemoryJson(value, label);
			if (canonical.length > 64e3) throw new Error(`${label} exceeds 64000 characters`);
			canonicals[i] = canonical;
			contributions[i] = Object.freeze({
				instanceKey: extension.instanceKey,
				typeId: extension.definition.manifest.typeId,
				slot: extension.definition.manifest.slot,
				value
			});
		}
		return {
			contributions: Object.freeze(contributions),
			canonicals
		};
	}
	sourceInstances() {
		this.assertOpen();
		return this.sourceList.map((source) => ({
			sourceInstanceKey: source.installed.instanceKey,
			sourceTypeId: source.installed.definition.manifest.typeId
		}));
	}
	async managementRevision(sourceInstanceKey, scope, signal) {
		this.assertOpen();
		const source = this.sources.get(instanceKey(sourceInstanceKey, "source"));
		if (source?.runtime.manage === void 0) throw new Error("Source does not expose management: " + sourceInstanceKey);
		const diagnostics = [];
		const failures = [];
		const facts = await this.sourceFacts(source, jsonClone({
			scope,
			scenario: "management.revision",
			budget: DEFAULT_MEMORY_VIEW_BUDGET
		}, "management revision request"), diagnostics, signal, failures);
		if (facts.availability === "unavailable") throw unavailableManagementError("Source is unavailable in the requested management scope", sourceInstanceKey, scope, facts, diagnostics, failures[0]);
		return facts.revision;
	}
	async managementCatalog(scope) {
		this.assertOpen();
		const request = jsonClone({
			scope,
			scenario: "management.catalog",
			budget: DEFAULT_MEMORY_VIEW_BUDGET
		}, "memory management catalog request");
		const diagnostics = [];
		const sources = await Promise.all(this.sourceList.map(async (source) => {
			const descriptor = source.installed.definition.manifest.management;
			if (descriptor === void 0) return null;
			const facts = await this.sourceFacts(source, request, diagnostics);
			return {
				sourceInstanceKey: source.installed.instanceKey,
				sourceTypeId: source.installed.definition.manifest.typeId,
				packageName: source.installed.definition.manifest.packageName,
				role: source.installed.definition.manifest.role,
				availability: facts.availability,
				revision: facts.revision,
				capabilities: facts.capabilities,
				management: descriptor,
				...facts.hints === void 0 ? {} : { hints: facts.hints }
			};
		}));
		return jsonClone({
			generationId: this.id,
			sources: sources.filter((source) => source !== null),
			...diagnostics.length === 0 ? {} : { diagnostics: diagnostics.sort((a, b) => (a.contributionInstanceKey ?? "").localeCompare(b.contributionInstanceKey ?? "")) }
		}, "memory Source management catalog");
	}
	async executeManagement(requestValue) {
		this.assertOpen();
		const sourceInstanceKey = instanceKey(requestValue.sourceInstanceKey, "source");
		const operation = id(requestValue.operation, "memory Source management operation");
		if (requestValue.mode !== "read" && requestValue.mode !== "mutate") throw new Error(`unsupported memory Source management mode: ${String(requestValue.mode)}`);
		if (requestValue.mode === "mutate") {
			if (requestValue.confirmed !== true) throw new Error("memory Source management mutation requires explicit confirmation");
			requiredText(requestValue.expectedRevision, "memory Source management expectedRevision", 500);
		}
		const source = this.sources.get(sourceInstanceKey);
		if (source?.runtime.manage === void 0 || source.installed.definition.manifest.management === void 0) throw new Error(`memory Source does not expose management operations: ${sourceInstanceKey}`);
		const diagnostics = [];
		const failures = [];
		const facts = await this.sourceFacts(source, jsonClone({
			scope: requestValue.scope,
			scenario: `management.${requestValue.mode}`,
			budget: DEFAULT_MEMORY_VIEW_BUDGET
		}, "memory Source management facts request"), diagnostics, requestValue.signal, failures);
		if (facts.availability === "unavailable") throw unavailableManagementError("memory Source is unavailable in the requested management scope", sourceInstanceKey, requestValue.scope, facts, diagnostics, failures[0]);
		if (requestValue.mode === "mutate" && requestValue.expectedRevision !== facts.revision) throw new Error(`memory Source management revision conflict: expected ${requestValue.expectedRevision}, current ${facts.revision}`);
		const request = {
			scope: jsonClone(requestValue.scope, "memory Source management scope"),
			sourceInstanceKey,
			mode: requestValue.mode,
			operation,
			input: jsonClone(requestValue.input, "memory Source management input"),
			...requestValue.expectedRevision === void 0 ? {} : { expectedRevision: requiredText(requestValue.expectedRevision, "memory Source management expectedRevision", 500) },
			confirmed: requestValue.confirmed === true,
			...requestValue.signal === void 0 ? {} : { signal: requestValue.signal }
		};
		const result = await source.runtime.manage(request);
		return jsonClone({
			revision: requiredText(result.revision, "memory Source management result revision", 500),
			value: result.value
		}, "memory Source management result");
	}
	async executeRoute(view, routeId, input, signal, budget = DEFAULT_MEMORY_VIEW_BUDGET, execution = view) {
		this.assertOpen();
		if (view.runtimeGeneration !== this.id) throw new Error("memory View belongs to a different runtime generation");
		const index = getViewLookupIndex(view);
		const route = index.routesById.get(routeId);
		if (route === void 0) throw new Error(`memory View Route is unavailable: ${routeId}`);
		const grant = index.grantsByKey.get(`${route.sourceInstanceKey}\u0000${route.readGrantId}`);
		if (grant === void 0) throw new Error(`memory View Route has no valid ReadGrant: ${routeId}`);
		assertInputSchema(route.inputSchema, input, "memory Route input");
		const executionBudget = normalizeBudget(budget);
		const maxCharacters = Math.min(route.maxCharacters ?? executionBudget.maxEvidenceCharacters, executionBudget.maxEvidenceCharacters);
		const maxResults = Math.min(route.maxResults ?? executionBudget.maxEvidenceResults, executionBudget.maxEvidenceResults);
		const boundedRoute = maxCharacters === route.maxCharacters && maxResults === route.maxResults && Object.isFrozen(route) ? route : Object.freeze({
			...route,
			maxCharacters,
			maxResults
		});
		signal?.throwIfAborted();
		const source = this.sources.get(route.sourceInstanceKey);
		if (source?.runtime.query === void 0) throw new Error(`memory Source cannot execute Route: ${route.sourceInstanceKey}`);
		let active = true;
		const read = async (selectedInput, limits = {}) => {
			if (!active) throw new Error("memory Strategy read continuation is no longer active");
			this.assertOpen();
			signal?.throwIfAborted();
			assertInputSchema(route.inputSchema, selectedInput, "memory Route input");
			const effResults = Math.min(maxResults, limits.maxResults === void 0 ? maxResults : positiveInteger(limits.maxResults, "Strategy maxResults", 1e4));
			const effCharacters = Math.min(maxCharacters, limits.maxCharacters === void 0 ? maxCharacters : positiveInteger(limits.maxCharacters, "Strategy maxCharacters", 1e7));
			const selectedRoute = effResults === boundedRoute.maxResults && effCharacters === boundedRoute.maxCharacters ? boundedRoute : Object.freeze({
				...boundedRoute,
				maxResults: effResults,
				maxCharacters: effCharacters
			});
			let ledger = this.routeCalls.get(execution);
			if (ledger === void 0) {
				ledger = /* @__PURE__ */ new Map();
				this.routeCalls.set(execution, ledger);
			}
			const counter = `${view.id}\u0000${route.id}`;
			const calls = ledger.get(counter) ?? 0;
			if (calls >= route.maxCalls) throw new Error(`memory View Route call budget is exhausted: ${route.id}`);
			ledger.set(counter, calls + 1);
			return normalizeEvidence(await source.runtime.query({
				view: this.sourceView(view, route.sourceInstanceKey, execution),
				route: selectedRoute,
				grant,
				input: jsonClone(selectedInput, "memory Route input"),
				...signal === void 0 ? {} : { signal }
			}), view, selectedRoute, executionBudget, this.now);
		};
		try {
			let policy = this.strategyTurns.get(execution);
			if (policy === void 0 && this.strategy.definition.createTurn !== void 0) {
				policy = this.strategy.definition.createTurn(view);
				if (typeof policy?.query !== "function") throw new Error("memory Strategy returned an invalid turn policy");
				this.strategyTurns.set(execution, policy);
			}
			const value = policy === void 0 ? await read(input) : await policy.query({
				route: boundedRoute,
				input: jsonClone(input, "memory Strategy input"),
				...signal === void 0 ? {} : { signal }
			}, read);
			signal?.throwIfAborted();
			return normalizeEvidence(value, view, boundedRoute, executionBudget, this.now);
		} finally {
			active = false;
		}
	}
	sourceView(view, sourceInstanceKey, execution) {
		let contexts = this.sourceContexts.get(execution);
		if (contexts === void 0) {
			contexts = /* @__PURE__ */ new Map();
			this.sourceContexts.set(execution, contexts);
		}
		const key = `${view.id}\u0000${sourceInstanceKey}`;
		let context = contexts.get(key);
		if (context === void 0) {
			context = Object.freeze({
				id: view.id,
				scope: deepFreeze(view.scope)
			});
			contexts.set(key, context);
		}
		return context;
	}
	async executeAction(view, offerId, input, authorize, signal, execution = view) {
		this.assertOpen();
		if (view.runtimeGeneration !== this.id) throw new Error("memory View belongs to a different runtime generation");
		const index = getViewLookupIndex(view);
		const offer = index.offersById.get(offerId);
		if (offer === void 0) throw new Error(`memory ActionOffer is unavailable: ${offerId}`);
		assertInputSchema(offer.inputSchema, input, "memory Action input");
		if (!await authorize(offer)) throw new Error(`memory ActionOffer is not currently authorized: ${offer.id}`);
		const source = this.sources.get(offer.sourceInstanceKey);
		if (source?.runtime.mutate === void 0) throw new Error(`memory Source cannot execute ActionOffer: ${offer.sourceInstanceKey}`);
		signal?.throwIfAborted();
		const grant = index.firstGrantBySource.get(offer.sourceInstanceKey);
		const receipt = await source.runtime.mutate({
			view: this.sourceView(view, offer.sourceInstanceKey, execution),
			offer,
			...grant === void 0 ? {} : { grant },
			input: jsonClone(input, "memory Action input"),
			...signal === void 0 ? {} : { signal }
		});
		if (receipt.viewId !== view.id || receipt.offerId !== offer.id || receipt.sourceInstanceKey !== offer.sourceInstanceKey) throw new Error("memory mutation Receipt is not bound to the requested ActionOffer");
		if (![
			"succeeded",
			"partial",
			"failed",
			"cancelled"
		].includes(receipt.status)) throw new Error("memory mutation Receipt has an invalid status");
		if (![
			"accepted",
			"candidate",
			"committed",
			"partial",
			"failed",
			"unknown"
		].includes(receipt.completion)) throw new Error("memory mutation Receipt has an invalid completion");
		if (receipt.completion === "committed") {
			if (receipt.status !== "succeeded" || typeof receipt.committedAt !== "string" || !Number.isFinite(Date.parse(receipt.committedAt))) throw new Error("committed memory Receipt requires successful status and an explicit commit timestamp");
		} else if (receipt.committedAt !== void 0) throw new Error("uncommitted memory Receipt cannot claim a commit timestamp");
		if (receipt.completion === "failed" && receipt.status === "succeeded") throw new Error("failed memory completion cannot have successful status");
		return jsonClone({
			...receipt,
			id: requiredText(receipt.id, "memory mutation Receipt id", 500)
		}, "memory mutation Receipt");
	}
	async dispose() {
		if (this.disposed) return;
		this.disposed = true;
		this.routeCalls = /* @__PURE__ */ new WeakMap();
		this.strategyTurns = /* @__PURE__ */ new WeakMap();
		this.sourceContexts = /* @__PURE__ */ new WeakMap();
		const failures = [];
		for (let i = this.sourceList.length - 1; i >= 0; i--) try {
			await this.sourceList[i].runtime.dispose?.();
		} catch (error) {
			failures.push(error);
		}
		if (failures.length > 0) throw new AggregateError(failures, `memory generation disposal failed: ${this.id}`);
	}
	sourceRuntime(sourceInstanceKey) {
		return this.sources.get(sourceInstanceKey)?.runtime;
	}
	assertOpen() {
		if (this.disposed) throw new Error(`memory runtime generation is disposed: ${this.id}`);
	}
};
function validateMemoryGraphComposition(snapshotValue, options = {}) {
	const snapshot = captureMemoryContributionSnapshot(snapshotValue);
	positiveInteger(options.sourceTimeoutMs ?? 1e4, "memory Source timeoutMs", 3e5);
	const strategy = snapshot.sources.length === 0 || snapshot.strategies.length === 0 ? void 0 : selectStrategy(snapshot.strategies, options);
	for (const installed of snapshot.sources) {
		jsonClone(options.sourceConfiguration?.(installed, strategy?.definition.manifest.typeId) ?? {}, "Source configuration");
		options.sourceCapabilities?.(installed);
	}
	if (strategy === void 0) return;
	validateMemoryPluginGraph(snapshot.plugins ?? [], [
		"source",
		...snapshot.sources.map((source) => `source.${source.definition.manifest.role}`),
		"strategy"
	]);
	const strategyManifest = strategy.definition.manifest;
	const slotSet = new Set(strategyManifest.extensionSlots ?? []);
	const extensions = (snapshot.strategyExtensions ?? []).filter((extension) => extension.definition.manifest.strategyTypeId === strategyManifest.typeId || extension.definition.manifest.strategyTypeId === "*" && slotSet.has(extension.definition.manifest.slot));
	for (const extension of extensions) {
		const slot = extension.definition.manifest.slot;
		if (!slotSet.has(slot)) throw new Error(`memory Strategy does not support extension slot: ${slot} (${extension.instanceKey})`);
	}
}
//#endregion
//#region src/core/contributions.ts
function prepareMemoryContributions(contribution, options) {
	const sources = [...contribution.sources ?? []];
	const strategies = [...contribution.strategies ?? []];
	const extensions = [...contribution.strategyExtensions ?? []];
	const entryId = options.instanceId.trim();
	if (entryId === "") throw new Error("installMemory requires a stable Loader Entry id");
	const provenance = (packageName) => ({
		packageName,
		entryId,
		...options.artifactDigest === void 0 ? {} : { artifactDigest: options.artifactDigest }
	});
	const plugins = contribution.plugin === void 0 ? [] : [{
		kind: "plugin",
		instanceKey: `plugin:${entryId}`,
		provenance: provenance(contribution.plugin.packageName),
		descriptor: contribution.plugin
	}];
	return {
		sources: sources.map((definition) => ({
			kind: "source",
			instanceKey: `source:${entryId}${sources.length > 1 ? `/${definition.manifest.typeId}` : ""}`,
			provenance: provenance(definition.manifest.packageName),
			definition,
			...options.effectiveDigest === void 0 ? {} : { effectiveDigest: options.effectiveDigest }
		})),
		strategies: strategies.map((definition) => ({
			kind: "strategy",
			instanceKey: `strategy:${entryId}${strategies.length > 1 ? `/${definition.manifest.typeId}` : ""}`,
			provenance: provenance(definition.manifest.packageName),
			definition
		})),
		strategyExtensions: extensions.map((definition) => ({
			kind: "strategy-extension",
			instanceKey: `strategy-extension:${entryId}${extensions.length > 1 ? `/${definition.manifest.typeId}` : ""}`,
			provenance: provenance(definition.manifest.packageName),
			definition
		})),
		plugins
	};
}
//#endregion
//#region src/core/generation.ts
var MemoryCompositionUnavailableError = class extends Error {
	evaluation;
	code = "memory-composition-unavailable";
	constructor(evaluation) {
		const reason = evaluation.diagnostics.map((diagnostic) => diagnostic.message).join("; ");
		super(`no Serving memory generation is available${reason === "" ? "" : `: ${reason}`}`);
		this.evaluation = evaluation;
		this.name = "MemoryCompositionUnavailableError";
	}
};
function isMemoryCompositionUnavailable(error) {
	return error instanceof Error && error.code === "memory-composition-unavailable";
}
function report(state, snapshot, diagnostics) {
	return Object.freeze({
		state,
		contributionRevision: snapshot.revision,
		sourceInstanceKeys: snapshot.sources.map((source) => source.instanceKey),
		diagnostics: Object.freeze(diagnostics.map((diagnostic) => Object.freeze({ ...diagnostic })))
	});
}
var MemoryGenerationHost = class {
	options;
	records = /* @__PURE__ */ new Map();
	serving;
	evaluation = Object.freeze({
		state: "incomplete",
		contributionRevision: 0,
		sourceInstanceKeys: [],
		diagnostics: [{
			code: "not-composed",
			message: "Memory contributions have not been composed."
		}]
	});
	closed = false;
	closing;
	onDrained;
	pendingDisposals = /* @__PURE__ */ new Set();
	disposalFailures = [];
	constructor(options = {}) {
		this.options = options;
	}
	reconcile(snapshot) {
		this.assertOpen();
		if (snapshot.sources.length === 0 || snapshot.strategies.length === 0) {
			const diagnostics = [];
			if (snapshot.sources.length === 0) diagnostics.push({
				code: "missing-source",
				message: "No Memory Source contribution is installed."
			});
			if (snapshot.strategies.length === 0) diagnostics.push({
				code: "missing-strategy",
				message: "No Memory Strategy contribution is installed."
			});
			this.evaluation = report("incomplete", snapshot, diagnostics);
			if (this.removesServingContribution(snapshot) || this.removesServingExtension(snapshot)) this.retireServing();
			return this.evaluation;
		}
		let candidate;
		try {
			candidate = new MemoryCompositionGeneration(snapshot, this.options);
		} catch (error) {
			this.evaluation = report("rejected", snapshot, [{
				code: "composition-rejected",
				message: error instanceof Error ? error.message : String(error)
			}]);
			if (this.removesServingContribution(snapshot) || this.removesServingExtension(snapshot)) this.retireServing();
			return this.evaluation;
		}
		const previous = this.serving;
		const existing = this.records.get(candidate.id);
		if (existing !== void 0) {
			this.disposeGeneration(candidate);
			existing.state = "serving";
			this.serving = existing;
			this.evaluation = existing.generation.report;
			if (previous !== void 0 && previous !== existing) this.retire(previous);
			return this.evaluation;
		}
		const record = {
			generation: candidate,
			leases: 0,
			state: "serving"
		};
		this.records.set(candidate.id, record);
		this.serving = record;
		this.evaluation = candidate.report;
		if (previous !== void 0) this.retire(previous);
		return this.evaluation;
	}
	acquire(generationId) {
		if (this.closed) throw new MemoryCompositionUnavailableError({
			state: "incomplete",
			contributionRevision: this.evaluation.contributionRevision,
			sourceInstanceKeys: [],
			diagnostics: [{
				code: "host-disposed",
				message: "The memory generation host is disposed."
			}]
		});
		const record = generationId === void 0 ? this.serving : this.records.get(generationId);
		if (record === void 0 || generationId === void 0 && record.state !== "serving") throw new MemoryCompositionUnavailableError(this.evaluation);
		record.leases += 1;
		let active = true;
		return Object.freeze({
			id: record.generation.id,
			generation: record.generation,
			release: () => {
				if (!active) return;
				active = false;
				record.leases -= 1;
				this.collect(record);
			}
		});
	}
	current() {
		return this.serving?.state === "serving" ? this.serving.generation : void 0;
	}
	get isDisposed() {
		return this.closed;
	}
	generation(id) {
		return this.records.get(id)?.generation;
	}
	inspect() {
		return Object.freeze({
			...this.serving?.state === "serving" ? { servingGenerationId: this.serving.generation.id } : {},
			drainingGenerationIds: Object.freeze([...this.records.values()].filter((record) => record.state === "draining").map((record) => record.generation.id)),
			evaluation: this.evaluation
		});
	}
	dispose() {
		if (this.closing !== void 0) return this.closing;
		this.closed = true;
		this.serving = void 0;
		const drained = new Promise((resolve) => {
			this.onDrained = resolve;
		});
		for (const record of [...this.records.values()]) this.retire(record);
		if (this.records.size === 0) this.onDrained?.();
		this.closing = (async () => {
			await drained;
			await Promise.all([...this.pendingDisposals]);
			if (this.disposalFailures.length > 0) throw new AggregateError(this.disposalFailures, "memory generation host disposal failed");
		})();
		return this.closing;
	}
	disposeGeneration(generation) {
		const task = generation.dispose().catch((error) => {
			this.disposalFailures.push(error);
		});
		this.pendingDisposals.add(task);
		task.finally(() => this.pendingDisposals.delete(task));
	}
	removesServingContribution(snapshot) {
		if (this.serving === void 0) return false;
		const available = /* @__PURE__ */ new Set([...snapshot.sources.map((source) => source.instanceKey), ...snapshot.strategies.map((strategy) => strategy.instanceKey)]);
		return [...this.serving.generation.report.sourceInstanceKeys, ...this.serving.generation.report.strategyInstanceKey === void 0 ? [] : [this.serving.generation.report.strategyInstanceKey]].some((key) => !available.has(key));
	}
	removesServingExtension(snapshot) {
		const available = new Set((snapshot.strategyExtensions ?? []).map((extension) => extension.instanceKey));
		return this.serving?.generation.report.strategyExtensionInstanceKeys?.some((key) => !available.has(key)) ?? false;
	}
	retireServing() {
		if (this.serving === void 0) return;
		const previous = this.serving;
		this.serving = void 0;
		this.retire(previous);
	}
	retire(record) {
		record.state = "draining";
		this.collect(record);
	}
	collect(record) {
		if (record.state !== "draining" || record.leases !== 0) return;
		if (this.records.get(record.generation.id) !== record) return;
		this.records.delete(record.generation.id);
		this.disposeGeneration(record.generation);
		if (this.closed && this.records.size === 0) this.onDrained?.();
	}
	assertOpen() {
		if (this.closed) throw new Error("memory generation host is disposed");
	}
};
//#endregion
//#region src/core/registry.ts
function insertSortedByInstanceKey(list, item) {
	const length = list.length;
	if (length === 0 || list[length - 1].instanceKey.localeCompare(item.instanceKey) <= 0) {
		list.push(item);
		return;
	}
	let low = 0;
	let high = length;
	while (low < high) {
		const mid = low + high >>> 1;
		if (list[mid].instanceKey.localeCompare(item.instanceKey) <= 0) low = mid + 1;
		else high = mid;
	}
	list.splice(low, 0, item);
}
function removeExact(list, item) {
	const last = list.length - 1;
	if (last < 0) return;
	if (list[last] === item) {
		list.pop();
		return;
	}
	const idx = list.indexOf(item);
	if (idx >= 0) list.splice(idx, 1);
}
var MemoryContributionRegistry = class {
	sources = /* @__PURE__ */ new Map();
	strategies = /* @__PURE__ */ new Map();
	extensions = /* @__PURE__ */ new Map();
	plugins = /* @__PURE__ */ new Map();
	sortedExtensions = [];
	sortedPlugins = [];
	contributionsByEntry = /* @__PURE__ */ new Map();
	pluginsByEntry = /* @__PURE__ */ new Map();
	listeners = /* @__PURE__ */ new Set();
	cachedSnapshot;
	revision = 0;
	currentRevision() {
		return this.revision;
	}
	install(value) {
		const incomingSources = value.sources ?? [];
		const incomingStrategies = value.strategies ?? [];
		const incomingExtensions = value.strategyExtensions ?? [];
		const incomingPlugins = value.plugins ?? [];
		if (incomingSources.length + incomingStrategies.length + incomingExtensions.length === 0) throw new Error("installMemory requires one Source, Strategy or Strategy extension contribution");
		for (let i = 0; i < incomingSources.length; i++) {
			const key = incomingSources[i].instanceKey;
			if (this.sources.has(key)) throw new Error(`memory Source instance is already installed: ${key}`);
		}
		for (let i = 0; i < incomingStrategies.length; i++) {
			const key = incomingStrategies[i].instanceKey;
			if (this.strategies.has(key)) throw new Error(`memory Strategy instance is already installed: ${key}`);
		}
		for (let i = 0; i < incomingExtensions.length; i++) {
			const key = incomingExtensions[i].instanceKey;
			if (this.extensions.has(key)) throw new Error(`memory Strategy extension instance is already installed: ${key}`);
		}
		for (let i = 0; i < incomingPlugins.length; i++) {
			const key = incomingPlugins[i].instanceKey;
			if (this.plugins.has(key)) throw new Error(`memory plugin instance is already installed: ${key}`);
		}
		const capturedSources = incomingSources.map(captureInstalledSource);
		const capturedStrategies = incomingStrategies.map(captureInstalledStrategy);
		const capturedExtensions = incomingExtensions.map(captureInstalledExtension);
		const capturedPlugins = incomingPlugins.map(captureInstalledPlugin);
		if (capturedPlugins.length > 1) capturedPlugins.sort((a, b) => a.instanceKey.localeCompare(b.instanceKey));
		const batchKeys = /* @__PURE__ */ new Set();
		for (let i = 0; i < capturedSources.length; i++) {
			const key = capturedSources[i].instanceKey;
			if (this.sources.has(key)) throw new Error(`memory Source instance is already installed: ${key}`);
			if (batchKeys.has(key)) throw new Error(`memory contribution instanceKey is duplicated: ${key}`);
			batchKeys.add(key);
		}
		for (let i = 0; i < capturedStrategies.length; i++) {
			const key = capturedStrategies[i].instanceKey;
			if (this.strategies.has(key)) throw new Error(`memory Strategy instance is already installed: ${key}`);
			if (batchKeys.has(key)) throw new Error(`memory contribution instanceKey is duplicated: ${key}`);
			batchKeys.add(key);
		}
		for (let i = 0; i < capturedExtensions.length; i++) {
			const key = capturedExtensions[i].instanceKey;
			if (this.extensions.has(key)) throw new Error(`memory Strategy extension instance is already installed: ${key}`);
			if (batchKeys.has(key)) throw new Error(`memory contribution instanceKey is duplicated: ${key}`);
			batchKeys.add(key);
		}
		if (capturedPlugins.length > 0) {
			const batchPluginKeys = /* @__PURE__ */ new Set();
			for (let i = 0; i < capturedPlugins.length; i++) {
				const key = capturedPlugins[i].instanceKey;
				if (this.plugins.has(key)) throw new Error(`memory plugin instance is already installed: ${key}`);
				if (batchPluginKeys.has(key)) throw new Error(`memory plugin instanceKey is duplicated: ${key}`);
				batchPluginKeys.add(key);
			}
		}
		let nextSortedExtensions = this.sortedExtensions;
		if (capturedExtensions.length > 0) {
			nextSortedExtensions = [...this.sortedExtensions, ...capturedExtensions];
			if (nextSortedExtensions.length > 1) nextSortedExtensions.sort((a, b) => a.instanceKey.localeCompare(b.instanceKey));
			validateExtensionSlotOwners(nextSortedExtensions);
		}
		if (capturedPlugins.length > 0 || this.plugins.size > 0) {
			const incomingByEntry = /* @__PURE__ */ new Map();
			const addIncoming = (item) => {
				let list = incomingByEntry.get(item.provenance.entryId);
				if (list === void 0) {
					list = [];
					incomingByEntry.set(item.provenance.entryId, list);
				}
				list.push(item);
			};
			for (let i = 0; i < capturedSources.length; i++) addIncoming(capturedSources[i]);
			for (let i = 0; i < capturedStrategies.length; i++) addIncoming(capturedStrategies[i]);
			for (let i = 0; i < capturedExtensions.length; i++) addIncoming(capturedExtensions[i]);
			for (const [entryId, added] of incomingByEntry) {
				const existingPlugins = this.pluginsByEntry.get(entryId);
				if (existingPlugins !== void 0 && existingPlugins.size > 0) {
					const combined = [...this.contributionsByEntry.get(entryId) ?? [], ...added];
					for (const plugin of existingPlugins) validatePluginDescriptorOwnership(plugin, combined);
				}
			}
			for (let i = 0; i < capturedPlugins.length; i++) {
				const plugin = capturedPlugins[i];
				const entryId = plugin.provenance.entryId;
				const existingOwned = this.contributionsByEntry.get(entryId);
				const addedOwned = incomingByEntry.get(entryId);
				validatePluginDescriptorOwnership(plugin, existingOwned === void 0 ? addedOwned : addedOwned === void 0 ? [...existingOwned] : [...existingOwned, ...addedOwned]);
			}
		}
		const recordContribution = (item) => {
			let set = this.contributionsByEntry.get(item.provenance.entryId);
			if (set === void 0) {
				set = /* @__PURE__ */ new Set();
				this.contributionsByEntry.set(item.provenance.entryId, set);
			}
			set.add(item);
		};
		for (let i = 0; i < capturedSources.length; i++) {
			const source = capturedSources[i];
			this.sources.set(source.instanceKey, source);
			recordContribution(source);
		}
		for (let i = 0; i < capturedStrategies.length; i++) {
			const strategy = capturedStrategies[i];
			this.strategies.set(strategy.instanceKey, strategy);
			recordContribution(strategy);
		}
		if (capturedExtensions.length > 0) {
			for (let i = 0; i < capturedExtensions.length; i++) {
				const extension = capturedExtensions[i];
				this.extensions.set(extension.instanceKey, extension);
				recordContribution(extension);
			}
			this.sortedExtensions = nextSortedExtensions;
		}
		for (let i = 0; i < capturedPlugins.length; i++) {
			const plugin = capturedPlugins[i];
			this.plugins.set(plugin.instanceKey, plugin);
			insertSortedByInstanceKey(this.sortedPlugins, plugin);
			let set = this.pluginsByEntry.get(plugin.provenance.entryId);
			if (set === void 0) {
				set = /* @__PURE__ */ new Set();
				this.pluginsByEntry.set(plugin.provenance.entryId, set);
			}
			set.add(plugin);
		}
		this.revision += 1;
		this.cachedSnapshot = void 0;
		if (this.listeners.size > 0) this.notify(this.snapshot());
		let active = true;
		return () => {
			if (!active) return;
			active = false;
			let changed = false;
			const unregisterContribution = (item) => {
				const set = this.contributionsByEntry.get(item.provenance.entryId);
				if (set !== void 0) {
					set.delete(item);
					if (set.size === 0) this.contributionsByEntry.delete(item.provenance.entryId);
				}
			};
			for (let i = 0; i < capturedSources.length; i++) {
				const source = capturedSources[i];
				if (this.sources.get(source.instanceKey) !== source) continue;
				this.sources.delete(source.instanceKey);
				unregisterContribution(source);
				changed = true;
			}
			for (let i = 0; i < capturedStrategies.length; i++) {
				const strategy = capturedStrategies[i];
				if (this.strategies.get(strategy.instanceKey) !== strategy) continue;
				this.strategies.delete(strategy.instanceKey);
				unregisterContribution(strategy);
				changed = true;
			}
			for (let i = 0; i < capturedExtensions.length; i++) {
				const extension = capturedExtensions[i];
				if (this.extensions.get(extension.instanceKey) !== extension) continue;
				this.extensions.delete(extension.instanceKey);
				removeExact(this.sortedExtensions, extension);
				unregisterContribution(extension);
				changed = true;
			}
			for (let i = 0; i < capturedPlugins.length; i++) {
				const plugin = capturedPlugins[i];
				if (this.plugins.get(plugin.instanceKey) !== plugin) continue;
				this.plugins.delete(plugin.instanceKey);
				removeExact(this.sortedPlugins, plugin);
				const set = this.pluginsByEntry.get(plugin.provenance.entryId);
				if (set !== void 0) {
					set.delete(plugin);
					if (set.size === 0) this.pluginsByEntry.delete(plugin.provenance.entryId);
				}
				changed = true;
			}
			if (!changed) return;
			this.revision += 1;
			this.cachedSnapshot = void 0;
			if (this.listeners.size > 0) this.notify(this.snapshot());
		};
	}
	snapshot() {
		if (this.cachedSnapshot !== void 0) return this.cachedSnapshot;
		if (this.sortedPlugins.length > 0) for (let i = 0; i < this.sortedPlugins.length; i++) {
			const plugin = this.sortedPlugins[i];
			const owned = this.contributionsByEntry.get(plugin.provenance.entryId);
			if (owned === void 0 || owned.size === 0) throw new Error(`memory plugin descriptor has no contribution: ${plugin.instanceKey}`);
		}
		const sources = Object.freeze([...this.sources.values()]);
		const strategies = Object.freeze([...this.strategies.values()]);
		const extensions = this.sortedExtensions.length === 0 ? void 0 : Object.freeze([...this.sortedExtensions]);
		const plugins = this.sortedPlugins.length === 0 ? void 0 : Object.freeze([...this.sortedPlugins]);
		const built = markCapturedSnapshot(Object.freeze({
			revision: this.revision,
			sources,
			strategies,
			...extensions === void 0 ? {} : { strategyExtensions: extensions },
			...plugins === void 0 ? {} : { plugins }
		}));
		this.cachedSnapshot = built;
		return built;
	}
	subscribe(listener) {
		this.listeners.add(listener);
		let active = true;
		return () => {
			if (!active) return;
			active = false;
			this.listeners.delete(listener);
		};
	}
	notify(snapshot) {
		for (const listener of [...this.listeners]) try {
			listener(snapshot);
		} catch {}
	}
};
//#endregion
//#region src/core/runtime.ts
function provideMemoryRuntime(context) {
	const runtime = new MemoryRuntime();
	context.provide("mnemonMemory", runtime.service);
	context.effect(() => () => runtime.dispose(), "dsh-mnemon.core()");
	return runtime;
}
var MemoryRuntime = class {
	service = Object.freeze({ installContributions: (contribution, options) => {
		if (this.closed) throw new Error("Memory Runtime is disposed");
		return this.installContributions(prepareMemoryContributions(contribution, options));
	} });
	contributions = new MemoryContributionRegistry();
	generationAttachments = /* @__PURE__ */ new Set();
	closed = false;
	disposal;
	disposalFailures = [];
	batchDepth = 0;
	batchSnapshot;
	committedListeners = /* @__PURE__ */ new Set();
	contributionsPending = false;
	reconciliations = /* @__PURE__ */ new Map();
	async batch(operation) {
		if (this.closed) throw new Error("Memory Runtime is disposed");
		if (this.batchDepth++ === 0) this.batchSnapshot = this.contributions.snapshot();
		try {
			return await operation();
		} finally {
			if (--this.batchDepth === 0) {
				this.batchSnapshot = void 0;
				const pending = [...this.reconciliations];
				this.reconciliations.clear();
				for (const [host, snapshot] of pending) {
					if (host.isDisposed) continue;
					try {
						host.reconcile(snapshot);
					} catch (error) {
						if (!host.isDisposed) throw error;
					}
				}
				if (this.contributionsPending) {
					this.contributionsPending = false;
					this.notifyCommitted();
				}
			}
		}
	}
	installContributions(value) {
		if (this.closed) throw new Error("Memory Runtime is disposed");
		const release = this.contributions.install(value);
		this.notifyCommitted();
		return () => {
			const revision = this.contributions.currentRevision();
			release();
			if (this.contributions.currentRevision() !== revision) this.notifyCommitted();
		};
	}
	contributionSnapshot() {
		return this.contributions.snapshot();
	}
	onContributionsChanged(listener) {
		return this.contributions.subscribe(listener);
	}
	committedContributionSnapshot() {
		return this.batchSnapshot ?? this.contributions.snapshot();
	}
	onCommittedContributionsChanged(listener) {
		this.committedListeners.add(listener);
		return () => {
			this.committedListeners.delete(listener);
		};
	}
	notifyCommitted() {
		if (this.closed) return;
		if (this.batchDepth) {
			this.contributionsPending = true;
			return;
		}
		if (this.committedListeners.size === 0) return;
		const snapshot = this.contributions.snapshot();
		for (const listener of [...this.committedListeners]) try {
			listener(snapshot);
		} catch {}
	}
	attachGeneration(options = {}) {
		if (this.closed) throw new Error("Memory Runtime is disposed");
		const host = new MemoryGenerationHost(options);
		host.reconcile(this.batchSnapshot ?? this.contributions.snapshot());
		if (this.batchSnapshot !== void 0) this.reconciliations.set(host, this.contributions.snapshot());
		let attached = true;
		let unsubscribe = () => {};
		const release = () => {
			if (!attached) return;
			attached = false;
			unsubscribe();
			this.reconciliations.delete(host);
		};
		unsubscribe = this.contributions.subscribe((snapshot) => {
			if (host.isDisposed) {
				release();
				return;
			}
			if (this.batchDepth) this.reconciliations.set(host, snapshot);
			else host.reconcile(snapshot);
		});
		let disposal;
		const attachment = {
			host,
			release,
			dispose: () => {
				if (disposal !== void 0) return disposal;
				release();
				disposal = host.dispose().finally(() => {
					this.generationAttachments.delete(attachment);
				});
				disposal.catch((error) => {
					this.disposalFailures.push(error);
				});
				return disposal;
			}
		};
		this.generationAttachments.add(attachment);
		return attachment;
	}
	dispose() {
		if (this.disposal !== void 0) return this.disposal;
		this.closed = true;
		this.committedListeners.clear();
		this.disposal = Promise.allSettled([...this.generationAttachments].map((attachment) => attachment.dispose())).then(() => {
			if (this.disposalFailures.length > 0) throw new AggregateError(this.disposalFailures, "Memory Runtime cleanup failed");
		});
		return this.disposal;
	}
};
//#endregion
export { captureMemoryContributionSnapshot as a, MemoryCompositionGeneration as i, isMemoryCompositionUnavailable as n, validateMemoryGraphComposition as o, prepareMemoryContributions as r, validateMemoryPluginGraph as s, provideMemoryRuntime as t };
