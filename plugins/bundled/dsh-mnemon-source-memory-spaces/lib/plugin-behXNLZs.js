import { isNativeProvider } from "./contracts.js";
import { a as digest, i as defineMemorySpaceProviderDefinition, o as requiredId } from "./definitions-DfmOqJjR.js";
//#region src/providers/catalog.ts
function normalizeUrl(value, label) {
	const normalized = value.trim().replace(/\/+$/u, "");
	let url;
	try {
		url = new URL(normalized);
	} catch {
		throw new Error(`${label} must be a valid http(s) URL`);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`${label} must use http or https`);
	if (url.username !== "" || url.password !== "") throw new Error(`${label} must not contain credentials`);
	return normalized;
}
function compileFieldGroup(fields) {
	const byKey = /* @__PURE__ */ new Map();
	const secretKeys = [];
	return {
		fields,
		compiled: fields.map((field) => {
			byKey.set(field.key, field);
			if (field.input === "secret") secretKeys.push(field.key);
			return {
				field,
				...field.options === void 0 ? {} : { optionSet: new Set(field.options.map((option) => option.value)) },
				...field.pattern === void 0 ? {} : { patternRegex: new RegExp(field.pattern, "u") }
			};
		}),
		byKey,
		keySet: new Set(byKey.keys()),
		secretKeys,
		secretKeySet: new Set(secretKeys)
	};
}
function normalizeString(value, field, optionSet, patternRegex) {
	let normalized = typeof value === "string" ? value.trim() : value === void 0 || value === null ? "" : String(value).trim();
	if (field.normalize === "trim-trailing-slash") normalized = normalized.replace(/\/+$/u, "");
	const maximum = field.maxLength ?? (field.input === "secret" ? 8e3 : 2e3);
	if (normalized.length > maximum) throw new Error(`${field.label} is too long (max ${maximum} characters)`);
	if (field.required && normalized === "") throw new Error(`${field.label} is required`);
	if (field.input === "url" && normalized !== "") return normalizeUrl(normalized, field.label);
	if (field.options !== void 0 && normalized !== "") {
		if (!(optionSet !== void 0 ? optionSet.has(normalized) : field.options.some((option) => option.value === normalized))) throw new Error(`${field.label} has an unsupported value`);
	}
	if (field.pattern !== void 0 && normalized !== "") {
		if (!(patternRegex ?? new RegExp(field.pattern, "u")).test(normalized)) throw new Error(field.validationMessage ?? `${field.label.charAt(0).toLowerCase()}${field.label.slice(1)} has an invalid format`);
	}
	return normalized;
}
function validateFieldBounds(field, value) {
	if (field.min !== void 0 && field.max !== void 0 && (value < field.min || value > field.max)) throw new Error(`${field.label.charAt(0).toLowerCase()}${field.label.slice(1)} must be within ${field.min}..${field.max}`);
	if (field.min !== void 0 && value < field.min) throw new Error(`${field.label} must be at least ${field.min}`);
	if (field.max !== void 0 && value > field.max) throw new Error(`${field.label} must be at most ${field.max}`);
}
function normalizeCompiledGroup(label, group, settingKind, input, previous, clearSecrets) {
	if (input !== void 0) {
		for (const key of Object.keys(input)) if (!group.keySet.has(key)) throw new Error(`unsupported ${label} ${settingKind}: ${key}`);
	}
	let clearSet;
	if (clearSecrets.length > 0) {
		for (const key of clearSecrets) if (group.byKey.get(key)?.input !== "secret") throw new Error(`cannot clear non-secret ${label} ${settingKind}: ${key}`);
		clearSet = new Set(clearSecrets);
	}
	const output = {};
	for (const { field: configField, optionSet, patternRegex } of group.compiled) {
		if (clearSet?.has(configField.key) === true) {
			output[configField.key] = "";
			continue;
		}
		const value = input?.[configField.key] ?? previous[configField.key] ?? configField.defaultValue;
		if (configField.input === "boolean") {
			if (value === void 0) continue;
			if (typeof value === "boolean") output[configField.key] = value;
			else if (value === "true" || value === "false") output[configField.key] = value === "true";
			else throw new Error(`${configField.label} must be true or false`);
			continue;
		}
		if (configField.input === "number") {
			if (value === void 0 || value === "") continue;
			const parsed = typeof value === "number" ? value : Number(value);
			if (!Number.isFinite(parsed)) throw new Error(`${configField.label} must be a finite number`);
			validateFieldBounds(configField, parsed);
			output[configField.key] = parsed;
			continue;
		}
		const normalized = normalizeString(value, configField, optionSet, patternRegex);
		if (normalized !== "" || configField.required || configField.input === "secret") output[configField.key] = normalized;
	}
	return output;
}
function publicCompiledGroup(group, connection, filterKnownKeys) {
	const settings = {};
	for (const [key, value] of Object.entries(connection)) if ((!filterKnownKeys || group.keySet.has(key)) && !group.secretKeySet.has(key)) settings[key] = value;
	const configuredSecrets = [];
	for (const key of group.secretKeys) if (String(connection[key] ?? "") !== "") configuredSecrets.push(key);
	return {
		settings,
		configuredSecrets
	};
}
var MemoryProviderCatalog = class {
	providers;
	byId = /* @__PURE__ */ new Map();
	constructor(providers) {
		const ids = /* @__PURE__ */ new Set();
		this.providers = Object.freeze(providers.map((provider) => {
			if (ids.has(provider.id)) throw new Error(`memory provider descriptor is already registered: ${provider.id}`);
			ids.add(provider.id);
			const frozen = Object.freeze(structuredClone(provider));
			this.byId.set(frozen.id, {
				descriptor: frozen,
				native: isNativeProvider(frozen),
				all: compileFieldGroup(frozen.fields),
				service: compileFieldGroup(frozen.fields.filter((field) => field.scope === "service")),
				memory: compileFieldGroup(frozen.fields.filter((field) => field.scope === "memory"))
			});
			return frozen;
		}));
	}
	require(id) {
		const compiled = this.byId.get(id);
		if (compiled === void 0) throw new Error(`unsupported memory provider: ${String(id)}`);
		return compiled;
	}
	has(id) {
		return typeof id === "string" && this.byId.has(id);
	}
	descriptor(id) {
		return this.require(id).descriptor;
	}
	serviceFields(id) {
		return [...this.require(id).service.fields];
	}
	memoryFields(id) {
		return [...this.require(id).memory.fields];
	}
	split(id, connection) {
		const { keySet } = this.require(id).service;
		const service = {};
		const memory = {};
		if (connection !== void 0) for (const [key, value] of Object.entries(connection)) if (keySet.has(key)) service[key] = value;
		else memory[key] = value;
		return {
			service,
			memory
		};
	}
	normalizeService(id, input, previous = {}, clearSecrets = []) {
		const compiled = this.require(id);
		return compiled.native ? {} : normalizeCompiledGroup(compiled.descriptor.label, compiled.service, "service setting", input, previous, clearSecrets);
	}
	normalizeMemory(id, input, previous = {}) {
		const compiled = this.require(id);
		return compiled.native ? {} : normalizeCompiledGroup(compiled.descriptor.label, compiled.memory, "memory setting", input, previous, []);
	}
	normalize(id, input, previous = {}, clearSecrets = []) {
		const compiled = this.require(id);
		return compiled.native ? {} : normalizeCompiledGroup(compiled.descriptor.label, compiled.all, "setting", input, previous, clearSecrets);
	}
	publicScoped(id, scope, connection) {
		const compiled = this.require(id);
		return publicCompiledGroup(scope === "service" ? compiled.service : compiled.memory, connection, true);
	}
	public(id, connection) {
		return publicCompiledGroup(this.require(id).all, connection, false);
	}
};
const EMPTY_MEMORY_PROVIDER_CATALOG = new MemoryProviderCatalog([]);
//#endregion
//#region src/providers/registry.ts
var MemoryAdapterFactoryRegistry = class {
	factories = /* @__PURE__ */ new Map();
	constructor(factories = []) {
		for (const factory of factories) this.register(factory);
	}
	register(factory) {
		if (this.factories.has(factory.id)) throw new Error(`memory adapter factory is already registered: ${factory.id}`);
		this.factories.set(factory.id, factory);
		let active = true;
		return () => {
			if (!active) return;
			active = false;
			if (this.factories.get(factory.id) === factory) this.factories.delete(factory.id);
		};
	}
	create(context) {
		const adapters = /* @__PURE__ */ new Map();
		for (const factory of this.factories.values()) {
			const adapter = factory.create(context);
			if (adapter.id !== factory.id) throw new Error(`memory adapter factory ${factory.id} returned ${adapter.id}`);
			if (adapters.has(adapter.id)) throw new Error(`memory adapter is already created: ${adapter.id}`);
			adapters.set(adapter.id, adapter);
		}
		return adapters;
	}
	ids() {
		return [...this.factories.keys()];
	}
};
var MemoryProviderAdapterRegistry = class extends MemoryAdapterFactoryRegistry {};
//#endregion
//#region src/providers/host.ts
const SOURCE_INSTANCE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,299}$/u;
function requiredSourceInstanceId(value) {
	const normalized = value.trim();
	if (!SOURCE_INSTANCE_ID.test(normalized)) throw new Error("Memory Spaces Source instanceId must start with a letter or digit and contain only letters, digits, ., _, :, / or -");
	return normalized;
}
function semanticManifest(manifest) {
	return {
		apiVersion: manifest.apiVersion,
		kind: manifest.kind,
		typeId: manifest.typeId,
		packageName: manifest.packageName,
		version: manifest.version,
		origin: manifest.origin,
		locality: manifest.locality,
		workspaceBinding: manifest.workspaceBinding,
		capabilities: manifest.capabilities,
		fields: manifest.fields.map((field) => ({
			key: field.key,
			scope: field.scope,
			role: field.role,
			input: field.input,
			required: field.required,
			defaultValue: field.defaultValue,
			min: field.min,
			max: field.max,
			maxLength: field.maxLength,
			pattern: field.pattern,
			normalize: field.normalize,
			discoveryDefaultFrom: field.discoveryDefaultFrom,
			options: field.options?.map((option) => option.value)
		})),
		secrets: manifest.secrets,
		scoreSemantics: manifest.scoreSemantics
	};
}
function assertRuntime(definition, adapter) {
	const { manifest } = definition;
	if (adapter.id !== manifest.typeId) throw new Error(`Memory Space Provider ${manifest.typeId} factory returned ${String(adapter.id)}`);
	const requiredMethods = [
		[manifest.capabilities.search, "search"],
		[manifest.capabilities.browse, "list"],
		[manifest.capabilities.graph, "graph"],
		[manifest.capabilities.related, "related"],
		[manifest.capabilities.remember, "remember"],
		[manifest.capabilities.link, "link"],
		[manifest.capabilities.forget, "forget"]
	];
	for (const [required, method] of requiredMethods) if (required && typeof adapter[method] !== "function") throw new Error(`Memory Space Provider ${manifest.typeId} declares ${String(method)} but its runtime does not implement it`);
	if (manifest.scoreSemantics === "normalized-relevance" && adapter.scoreSemantics?.kind !== "normalized-relevance") throw new Error(`Memory Space Provider ${manifest.typeId} declares normalized scores but its runtime does not`);
}
function instanceAdapter(adapter, instanceId) {
	return new Proxy(adapter, { get(target, property) {
		if (property === "id") return instanceId;
		const value = Reflect.get(target, property, target);
		return typeof value === "function" ? value.bind(target) : value;
	} });
}
var MemorySpaceProviderSnapshot = class {
	digest;
	entries;
	constructor(entries) {
		const sorted = [...entries].sort((left, right) => left.childKey.localeCompare(right.childKey));
		this.entries = Object.freeze(sorted.map((entry) => Object.freeze({ ...entry })));
		this.digest = digest(sorted.map((entry) => ({
			childKey: entry.childKey,
			instanceId: entry.instanceId,
			configDigest: entry.configDigest,
			manifest: semanticManifest(entry.definition.manifest)
		})), "Memory Space Provider snapshot");
		Object.freeze(this);
	}
	descriptors() {
		return this.entries.map(({ instanceId, definition }) => ({
			id: instanceId,
			...instanceId === definition.manifest.typeId ? {} : { typeId: definition.manifest.typeId },
			label: definition.manifest.label,
			...definition.manifest.icon === void 0 ? {} : { icon: structuredClone(definition.manifest.icon) },
			kind: definition.manifest.locality,
			workspaceBinding: definition.manifest.workspaceBinding,
			summary: definition.manifest.summary,
			...definition.manifest.summaryI18nKey === void 0 ? {} : { summaryI18nKey: definition.manifest.summaryI18nKey },
			origin: definition.manifest.origin,
			capabilities: structuredClone(definition.manifest.capabilities),
			fields: structuredClone(definition.manifest.fields)
		}));
	}
	adapterRegistry() {
		return new MemoryProviderAdapterRegistry(this.entries.map(({ instanceId, definition }) => ({
			id: instanceId,
			create: (context) => {
				const adapter = definition.create({
					...context,
					providerInstanceId: instanceId,
					manifest: definition.manifest
				});
				assertRuntime(definition, adapter);
				return instanceAdapter(adapter, instanceId);
			}
		})));
	}
};
var PrivateMemorySpaceProviderHost = class {
	sourceInstanceId;
	registrations = /* @__PURE__ */ new Map();
	constructor(sourceInstanceId) {
		this.sourceInstanceId = sourceInstanceId;
		this.sourceInstanceId = requiredSourceInstanceId(sourceInstanceId);
	}
	bind(instanceIdValue, moduleTypeIdValue, config) {
		const instanceId = requiredId(instanceIdValue, "Memory Space Provider instanceId");
		const moduleTypeId = requiredId(moduleTypeIdValue, "Memory Space Provider module id");
		const childKey = `${this.sourceInstanceId}/provider:${instanceId}`;
		const configDigest = digest(config ?? null, `Memory Space Provider ${instanceId} config`);
		let installed = false;
		return Object.freeze({ install: (owner, definitionValue) => {
			if (installed) throw new Error(`Memory Space Provider child already installed a definition: ${childKey}`);
			const definition = defineMemorySpaceProviderDefinition(definitionValue);
			if (definition.manifest.typeId !== moduleTypeId) throw new Error(`Memory Space Provider module ${moduleTypeId} installed definition ${definition.manifest.typeId}`);
			installed = true;
			return owner.effect(() => {
				if (this.registrations.has(childKey)) throw new Error(`Memory Space Provider child is already installed: ${childKey}`);
				const registration = Object.freeze({
					childKey,
					instanceId,
					configDigest,
					definition
				});
				this.registrations.set(childKey, registration);
				let active = true;
				return () => {
					if (!active) return;
					active = false;
					if (this.registrations.get(childKey) === registration) this.registrations.delete(childKey);
				};
			}, `dsh-mnemon: install private Provider ${childKey}`);
		} });
	}
	has(instanceId) {
		return this.registrations.has(`${this.sourceInstanceId}/provider:${instanceId}`);
	}
	snapshot() {
		return new MemorySpaceProviderSnapshot([...this.registrations.values()]);
	}
};
//#endregion
//#region src/providers/plugin.ts
function createMemorySpaceProviderPlugin(entry, host) {
	const plugin = {
		name: `dsh-mnemon-provider-${entry.module.id}`,
		apply(ctx, config = entry.config) {
			return entry.module.apply(ctx, host.bind(entry.instanceId, entry.module.id, config), config);
		}
	};
	if (entry.module.Config !== void 0) plugin.Config = entry.module.Config;
	return plugin;
}
//#endregion
export { MemoryProviderCatalog as a, EMPTY_MEMORY_PROVIDER_CATALOG as i, PrivateMemorySpaceProviderHost as n, MemoryProviderAdapterRegistry as r, createMemorySpaceProviderPlugin as t };
