import z from "@deepseek-ai/schemastery";
import { closeSync, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { Client } from "ssh2";
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { isAbsolute as isAbsolute$1, join as join$1 } from "node:path/posix";
import { Entry } from "@napi-rs/keyring";
import { spawn } from "node:child_process";
import { Duplex } from "node:stream";
import { createServer } from "node:net";
import { unlink } from "node:fs/promises";
import { WebSocket, WebSocketServer } from "ws";
import { defineTool } from "@deepseek-ai/dsh-tools";
//#region src/dsh-home.ts
/** Resolves DSH_HOME and DSH_AGENTS_HOME from non-blank environment overrides, then platform home fallbacks matching @deepseek-ai/dsh-home-paths. */
function expandHome$1(path, home = homedir()) {
	const j = home.startsWith("/") ? join$1 : join;
	if (path === "~") return home;
	if (path.startsWith("~/") || path.startsWith("~\\")) return j(home, path.slice(2));
	return path;
}
function resolveUserRoot(envValue, defaultDirName, home) {
	const isPosix = home.startsWith("/");
	const j = isPosix ? join$1 : join;
	const isAbs = isPosix ? isAbsolute$1 : isAbsolute;
	if (envValue !== void 0 && envValue.trim() !== "") {
		const expanded = expandHome$1(envValue.trim(), home);
		return isAbs(expanded) ? expanded : j(process.cwd(), expanded);
	}
	return j(home, defaultDirName);
}
function resolveDshHome(env = process.env, home = homedir()) {
	return resolveUserRoot(env.DSH_HOME, ".dsh", home);
}
function dshHome() {
	return resolveDshHome();
}
//#endregion
//#region src/secret-vault.ts
const KEYRING_SERVICE = "dsh-ssh";
const KEYRING_ACCOUNT = "master-key-v1";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
function isSecretEnvelope(value) {
	if (typeof value !== "object" || value === null) return false;
	const envelope = value;
	return envelope.version === 1 && envelope.algorithm === "aes-256-gcm" && typeof envelope.iv === "string" && typeof envelope.tag === "string" && typeof envelope.ciphertext === "string";
}
function systemSecretKeyStore() {
	let entry;
	const open = () => {
		entry ??= new Entry(KEYRING_SERVICE, KEYRING_ACCOUNT, process.platform === "linux" ? { linux: { store: "secret-service" } } : void 0);
		return entry;
	};
	return {
		read: () => open().getPassword(),
		write: (value) => {
			open().setPassword(value);
		}
	};
}
function keyringFailure(action, error, platform = process.platform) {
	const message = error instanceof Error ? error.message : String(error);
	return /* @__PURE__ */ new Error(`system keychain ${action} failed: ${message}${platform === "linux" ? "; dsh-ssh needs the Linux Secret Service for stored credentials (host metadata remains readable)" : ""}`);
}
var KeyringSecretVault = class {
	store;
	key;
	constructor(store = systemSecretKeyStore()) {
		this.store = store;
	}
	encrypt(value, context) {
		const iv = randomBytes(IV_BYTES);
		const cipher = createCipheriv("aes-256-gcm", this.masterKey(true), iv);
		cipher.setAAD(Buffer.from(context, "utf8"));
		const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
		return {
			version: 1,
			algorithm: "aes-256-gcm",
			iv: iv.toString("base64"),
			tag: cipher.getAuthTag().toString("base64"),
			ciphertext: ciphertext.toString("base64")
		};
	}
	decrypt(envelope, context) {
		const iv = Buffer.from(envelope.iv, "base64");
		const tag = Buffer.from(envelope.tag, "base64");
		if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw new Error("stored SSH secret envelope is invalid");
		try {
			const decipher = createDecipheriv("aes-256-gcm", this.masterKey(false), iv);
			decipher.setAAD(Buffer.from(context, "utf8"));
			decipher.setAuthTag(tag);
			return Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, "base64")), decipher.final()]).toString("utf8");
		} catch (error) {
			if (error instanceof Error && error.message.startsWith("system keychain")) throw error;
			throw new Error("stored SSH secret cannot be decrypted; re-enter it or restore the system keychain master key", { cause: error });
		}
	}
	masterKey(create) {
		if (this.key !== void 0) return this.key;
		let encoded;
		try {
			encoded = this.store.read();
		} catch (error) {
			throw keyringFailure("read", error);
		}
		if (encoded === null) {
			if (!create) throw new Error("system keychain has no dsh-ssh master key; stored SSH secrets cannot be decrypted");
			const created = randomBytes(KEY_BYTES);
			try {
				this.store.write(created.toString("base64"));
			} catch (error) {
				throw keyringFailure("write", error);
			}
			this.key = created;
			return created;
		}
		const decoded = Buffer.from(encoded, "base64");
		if (decoded.length !== KEY_BYTES || decoded.toString("base64") !== encoded) throw new Error("system keychain contains an invalid dsh-ssh master key");
		this.key = decoded;
		return decoded;
	}
};
//#endregion
//#region src/ssh-config.ts
/**
* Minimal importer: expand Include, skip Match, use the first Host pattern,
* support `~` and segment globs, resolve relative includes against the root
* config directory, and never read one file twice.
*/
/** Bound Include recursion so cycles and runaway chains stop. */
const MAX_INCLUDE_DEPTH = 16;
const LINE_RE = /^([A-Za-z0-9_-]+)\s+(.+)$/;
function expandTilde(path) {
	if (path === "~") return homedir();
	if (path.startsWith("~/")) return join(homedir(), path.slice(2));
	return path;
}
function segmentMatcher(segment) {
	const escaped = segment.replace(/[.+^${}()|[\]\\]/g, "\\$&");
	return new RegExp("^" + escaped.replace(/\*/g, ".*").replace(/\?/g, ".") + "$");
}
/** Match whole path segments and sort results so glob imports stay deterministic. */
function globSegments(prefix, segments) {
	const [head, ...rest] = segments;
	if (head === void 0) return [prefix];
	if (!/[*?]/.test(head)) return globSegments(join(prefix, head), rest);
	let names;
	try {
		names = readdirSync(prefix);
	} catch {
		return [];
	}
	const matcher = segmentMatcher(head);
	return names.filter((name) => matcher.test(name)).sort().flatMap((name) => globSegments(join(prefix, name), rest));
}
/** Resolve one Include pathname to the existing regular files it names. */
function resolveInclude(spec, baseDir) {
	const expanded = expandTilde(spec);
	const full = isAbsolute(expanded) ? expanded : join(baseDir, expanded);
	if (!/[*?]/.test(full)) return existsSync(full) ? [full] : [];
	const root = /^([A-Za-z]:[\\/]|[\\/])/.exec(full)?.[1] ?? "";
	const segments = full.slice(root.length).split(/[\\/]+/).filter((part) => part !== "");
	return globSegments(root === "" ? "." : root, segments).filter((path) => {
		try {
			return statSync(path).isFile();
		} catch {
			return false;
		}
	});
}
function readLines(file, baseDir, visited, depth) {
	if (depth > MAX_INCLUDE_DEPTH) return [];
	let key;
	try {
		key = realpathSync(file);
	} catch {
		return [];
	}
	if (visited.has(key)) return [];
	visited.add(key);
	let text;
	try {
		text = readFileSync(key, "utf8");
	} catch {
		return [];
	}
	const out = [];
	for (const raw of text.split(/\r?\n/)) {
		const match = LINE_RE.exec(raw.trim());
		if (match === null || match[1].toLowerCase() !== "include") {
			out.push(raw);
			continue;
		}
		for (const spec of match[2].trim().split(/\s+/).filter((part) => part !== "")) for (const included of resolveInclude(spec, baseDir)) out.push(...readLines(included, baseDir, visited, depth + 1));
	}
	return out;
}
function readSshConfigBlocks(configPath) {
	const blocks = [];
	const skipped = [];
	const lines = readLines(configPath, dirname(configPath), /* @__PURE__ */ new Set(), 0);
	let current;
	for (const raw of lines) {
		const match = LINE_RE.exec(raw.trim());
		if (match === null) continue;
		const key = match[1].toLowerCase();
		const value = match[2].trim();
		if (key === "host") {
			current = {
				pattern: value,
				props: {}
			};
			blocks.push(current);
			continue;
		}
		if (key === "match") {
			skipped.push({
				name: "Match " + value,
				reason: "match"
			});
			current = void 0;
			continue;
		}
		if (current !== void 0) current.props[key] = value;
	}
	return {
		blocks,
		skipped
	};
}
//#endregion
//#region src/store.ts
/** Atomically persist host entries in `$DSH_HOME/dsh-ssh.json` with every secret encrypted by the system-keychain vault. */
const FORMAT_VERSION = 2;
const MAX_PRIVATE_KEY_BYTES = 48 * 1024;
function storePath() {
	return join(dshHome(), "dsh-ssh.json");
}
function sshConfigPath() {
	return join(homedir(), ".ssh", "config");
}
function validateAuth(auth) {
	if (typeof auth !== "object" || auth === null) return "auth must be an object";
	const a = auth;
	if (a.kind !== "key" && a.kind !== "password" && a.kind !== "agent") return "auth.kind must be key, password or agent";
	if (a.kind === "key") {
		const hasPath = typeof a.keyPath === "string" && a.keyPath.trim() !== "";
		const hasPrivateKey = typeof a.privateKey === "string" && a.privateKey.trim() !== "";
		if (!hasPath && !hasPrivateKey) return "auth.keyPath or auth.privateKey is required for key auth";
		if (a.keyPath !== void 0 && typeof a.keyPath !== "string") return "auth.keyPath must be a string when provided";
		if (a.privateKey !== void 0 && (typeof a.privateKey !== "string" || privateKeyError(a.privateKey) !== void 0)) return "auth.privateKey must be a PEM or OpenSSH private key under 48 KiB";
		if (a.passphrase !== void 0 && typeof a.passphrase !== "string") return "auth.passphrase must be a string when provided";
	}
	if (a.kind === "password" && a.password !== void 0 && typeof a.password !== "string") return "auth.password must be a string when provided";
	if (a.kind === "agent" && a.agentPath !== void 0 && typeof a.agentPath !== "string") return "auth.agentPath must be a string when provided";
}
const UNSAFE_SHELL_PUNCT_RE = /[`$;|&<>()'"\\]/;
function hasUnsafeShellChar(value) {
	if (UNSAFE_SHELL_PUNCT_RE.test(value)) return true;
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 32 || code === 127) return true;
	}
	return false;
}
function validateHostPayload(payload) {
	if (typeof payload !== "object" || payload === null) return "body must be a JSON object";
	const p = payload;
	if (typeof p.host !== "string" || p.host.trim() === "") return "host is required";
	if (typeof p.user !== "string" || p.user.trim() === "") return "user is required";
	if (hasUnsafeShellChar(p.host.trim())) return "host contains disallowed whitespace or shell characters";
	if (hasUnsafeShellChar(p.user.trim())) return "user contains disallowed whitespace or shell characters";
	if (p.auth !== void 0) {
		const authError = validateAuth(p.auth);
		if (authError !== void 0) return authError;
	}
	if (p.port !== void 0 && (typeof p.port !== "number" || !Number.isInteger(p.port) || p.port < 1 || p.port > 65535)) return "port must be an integer in 1..65535";
	if (p.proxyJump !== void 0 && (!Array.isArray(p.proxyJump) || p.proxyJump.some((x) => typeof x !== "string" || x === ""))) return "proxyJump must be an array of alias strings";
	if (p.proxyCommand !== void 0 && typeof p.proxyCommand !== "string") return "proxyCommand must be a string when provided";
	const proxyCommand = typeof p.proxyCommand === "string" ? normalizeProxyCommand(p.proxyCommand) : void 0;
	const proxyJump = Array.isArray(p.proxyJump) ? p.proxyJump : [];
	if (proxyCommand !== void 0 && proxyJump.length > 0) return "proxyCommand and proxyJump cannot be combined — pick one transport per host";
	if (p.tags !== void 0 && (!Array.isArray(p.tags) || p.tags.some((x) => typeof x !== "string"))) return "tags must be an array of strings";
	if (p.forwardAgent !== void 0 && typeof p.forwardAgent !== "boolean") return "forwardAgent must be a boolean";
}
function buildValidatedHostEntry(payload, now) {
	const alias = payload.alias?.trim();
	if (!alias) throw new Error("alias is required");
	const aliasError = validateAlias(alias);
	if (aliasError !== void 0) throw new Error(aliasError);
	const bodyError = validateHostPayload(payload);
	if (bodyError !== void 0) throw new Error(bodyError);
	if (payload.auth === void 0) throw new Error("auth is required");
	return {
		alias,
		host: payload.host.trim(),
		port: payload.port ?? 22,
		user: payload.user.trim(),
		auth: {
			kind: payload.auth.kind,
			keyPath: payload.auth.kind === "key" ? expandHome(payload.auth.keyPath?.trim() ?? "") || void 0 : void 0,
			passphrase: payload.auth.kind === "key" ? payload.auth.passphrase || void 0 : void 0,
			password: payload.auth.kind === "password" ? payload.auth.password : void 0,
			privateKey: payload.auth.kind === "key" ? normalizePrivateKey(payload.auth.privateKey) : void 0,
			managedKeyId: payload.auth.kind === "key" ? payload.auth.managedKeyId : void 0,
			agentPath: payload.auth.kind === "agent" ? normalizeAgentPath(payload.auth.agentPath) : void 0
		},
		proxyJump: [...payload.proxyJump ?? []],
		proxyCommand: normalizeProxyCommand(payload.proxyCommand),
		description: payload.description?.trim() || void 0,
		environment: payload.environment?.trim() || void 0,
		tags: [...payload.tags ?? []].map((tag) => tag.trim()).filter((tag) => tag !== ""),
		location: payload.location?.trim() || void 0,
		forwardAgent: payload.forwardAgent === true ? true : void 0,
		createdAt: now,
		updatedAt: now
	};
}
/** Alias grammar accepts IP and domain-style identifiers. */
const ALIAS_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
function validateAlias(alias) {
	if (!ALIAS_RE.test(alias)) return "alias must be letters, digits, dots, hyphens or underscores";
}
var HostStore = class {
	path;
	sshConfigOverride;
	vault;
	constructor(path, sshConfigOverride, vault = new KeyringSecretVault()) {
		this.path = resolve(path ?? storePath());
		this.sshConfigOverride = sshConfigOverride;
		this.vault = vault;
	}
	list(query) {
		const file = this.load();
		const needle = query?.trim().toLowerCase();
		if (needle === void 0 || needle === "") return [...file.hosts];
		return file.hosts.filter((entry) => entry.alias.toLowerCase().includes(needle) || (entry.description ?? "").toLowerCase().includes(needle) || entry.host.toLowerCase().includes(needle) || entry.tags.some((tag) => tag.toLowerCase().includes(needle)));
	}
	/** Secret-free host list that never opens the keychain, decrypts, or migrates the store. */
	listSummaries(query) {
		return this.storedHosts(query).map((entry) => this.summarize(entry));
	}
	/** Browser-only host list with the same keychain-free guarantee as listSummaries. */
	listPanelSummaries(query) {
		return this.storedHosts(query).map((entry) => this.summarizePanel(entry));
	}
	/** Presence check that never decrypts, so plugin activation does not depend on keychain availability. */
	hasStoredHosts() {
		try {
			const parsed = JSON.parse(readFileSync(this.path, "utf8"));
			return Array.isArray(parsed.hosts) && parsed.hosts.length > 0;
		} catch {
			return false;
		}
	}
	find(alias) {
		return this.load().hosts.find((entry) => entry.alias === alias);
	}
	/** Secret-free host lookup that never opens the keychain, decrypts, or migrates the store. */
	findSummary(alias) {
		const entry = this.readStored()?.hosts.find((candidate) => candidate.alias === alias);
		return entry === void 0 ? void 0 : this.summarize(entry);
	}
	/** Secret-free projection for browser and agent surfaces. */
	summarize(entry) {
		let keyReady = true;
		if (entry.auth.kind === "key") keyReady = entry.auth.privateKey !== void 0 || entry.auth.keyPath !== void 0 && entry.auth.keyPath !== "" && existsSync(expandHome(entry.auth.keyPath));
		else if (entry.auth.kind === "agent") keyReady = false;
		return {
			alias: entry.alias,
			host: entry.host,
			port: entry.port,
			user: entry.user,
			auth: entry.auth.kind,
			keyReady,
			proxyJump: [...entry.proxyJump],
			...entry.proxyCommand !== void 0 ? { proxyCommand: entry.proxyCommand } : {},
			...entry.description !== void 0 ? { description: entry.description } : {},
			...entry.environment !== void 0 ? { environment: entry.environment } : {},
			tags: [...entry.tags],
			...entry.location !== void 0 ? { location: entry.location } : {},
			forwardAgent: entry.forwardAgent === true,
			createdAt: entry.createdAt,
			updatedAt: entry.updatedAt
		};
	}
	/** Browser-only projection exposing the stored key path for managed-key matching. */
	summarizePanel(entry) {
		return {
			...this.summarize(entry),
			...entry.auth.kind === "key" && entry.auth.keyPath !== void 0 && entry.auth.keyPath !== "" ? { keyPath: entry.auth.keyPath } : {},
			...entry.auth.kind === "key" && entry.auth.managedKeyId !== void 0 ? { managedKeyId: entry.auth.managedKeyId } : {}
		};
	}
	create(payload) {
		const entry = buildValidatedHostEntry(payload, Date.now());
		const file = this.load();
		if (file.hosts.some((existing) => existing.alias === entry.alias)) throw new Error(`alias '${entry.alias}' already exists`);
		const nextFile = {
			version: file.version,
			hosts: [...file.hosts, entry],
			...file.keys !== void 0 ? { keys: file.keys } : {}
		};
		this.save(nextFile);
		return entry;
	}
	update(alias, patch) {
		const file = this.load();
		const index = file.hosts.findIndex((candidate) => candidate.alias === alias);
		if (index < 0) throw new Error(`alias '${alias}' not found`);
		const entry = file.hosts[index];
		if (patch.host !== void 0 && (typeof patch.host !== "string" || patch.host.trim() === "")) throw new Error("host is required");
		if (patch.user !== void 0 && (typeof patch.user !== "string" || patch.user.trim() === "")) throw new Error("user is required");
		if (patch.port !== void 0 && (typeof patch.port !== "number" || !Number.isInteger(patch.port) || patch.port < 1 || patch.port > 65535)) throw new Error("port must be an integer in 1..65535");
		if (patch.proxyJump !== void 0 && (!Array.isArray(patch.proxyJump) || patch.proxyJump.some((x) => typeof x !== "string" || x === ""))) throw new Error("proxyJump must be an array of alias strings");
		if (patch.proxyCommand !== void 0 && typeof patch.proxyCommand !== "string") throw new Error("proxyCommand must be a string when provided");
		if (patch.forwardAgent !== void 0 && typeof patch.forwardAgent !== "boolean") throw new Error("forwardAgent must be a boolean");
		const mergedProxyCommand = patch.proxyCommand !== void 0 ? normalizeProxyCommand(patch.proxyCommand) : entry.proxyCommand;
		if (mergedProxyCommand !== void 0 && (patch.proxyJump ?? entry.proxyJump).length > 0) throw new Error("proxyCommand and proxyJump cannot be combined — pick one transport per host");
		if (patch.tags !== void 0 && (!Array.isArray(patch.tags) || patch.tags.some((x) => typeof x !== "string"))) throw new Error("tags must be an array of strings");
		if (patch.description !== void 0 && typeof patch.description !== "string") throw new Error("description must be a string when provided");
		if (patch.environment !== void 0 && typeof patch.environment !== "string") throw new Error("environment must be a string when provided");
		if (patch.location !== void 0 && typeof patch.location !== "string") throw new Error("location must be a string when provided");
		if (patch.auth !== void 0) {
			const authError = validateAuth(patch.auth);
			if (authError !== void 0) throw new Error(authError);
		}
		let nextAuth = entry.auth;
		if (patch.auth !== void 0) {
			const auth = patch.auth;
			const nextKeyPath = auth.kind === "key" ? expandHome(auth.keyPath?.trim() ?? "") || void 0 : void 0;
			const nextPrivateKey = auth.kind === "key" ? normalizePrivateKey(auth.privateKey) : void 0;
			const keyChanged = auth.kind === "key" && (nextKeyPath !== entry.auth.keyPath || nextPrivateKey !== entry.auth.privateKey);
			nextAuth = {
				kind: auth.kind,
				keyPath: nextKeyPath,
				passphrase: auth.kind === "key" ? auth.passphrase !== void 0 ? auth.passphrase || void 0 : keyChanged ? void 0 : entry.auth.passphrase : void 0,
				password: auth.kind === "password" ? auth.password : void 0,
				privateKey: nextPrivateKey,
				managedKeyId: auth.kind === "key" ? auth.managedKeyId : void 0,
				agentPath: auth.kind === "agent" ? auth.agentPath !== void 0 ? normalizeAgentPath(auth.agentPath) : entry.auth.agentPath : void 0
			};
		}
		const nextEntry = {
			...entry,
			host: patch.host !== void 0 ? patch.host.trim() : entry.host,
			port: patch.port !== void 0 ? patch.port : entry.port,
			user: patch.user !== void 0 ? patch.user.trim() : entry.user,
			auth: nextAuth,
			proxyJump: patch.proxyJump !== void 0 ? [...patch.proxyJump] : entry.proxyJump,
			proxyCommand: patch.proxyCommand !== void 0 ? mergedProxyCommand : entry.proxyCommand,
			description: patch.description !== void 0 ? patch.description.trim() || void 0 : entry.description,
			environment: patch.environment !== void 0 ? patch.environment.trim() || void 0 : entry.environment,
			tags: patch.tags !== void 0 ? [...patch.tags].map((tag) => tag.trim()).filter((tag) => tag !== "") : entry.tags,
			location: patch.location !== void 0 ? patch.location.trim() || void 0 : entry.location,
			forwardAgent: patch.forwardAgent !== void 0 ? patch.forwardAgent === true ? true : void 0 : entry.forwardAgent,
			updatedAt: Date.now()
		};
		const nextFile = {
			version: file.version,
			hosts: file.hosts.map((candidate, candidateIndex) => candidateIndex === index ? nextEntry : candidate),
			...file.keys !== void 0 ? { keys: file.keys } : {}
		};
		this.save(nextFile);
		return nextEntry;
	}
	delete(alias) {
		const file = this.load();
		const index = file.hosts.findIndex((candidate) => candidate.alias === alias);
		if (index < 0) throw new Error(`alias '${alias}' not found`);
		const nextFile = {
			version: file.version,
			hosts: file.hosts.filter((_, candidateIndex) => candidateIndex !== index),
			...file.keys !== void 0 ? { keys: file.keys } : {}
		};
		this.save(nextFile);
	}
	listKeys() {
		const file = this.readStored();
		if (file === void 0) return [];
		return (file.keys ?? []).map((key) => this.summarizeKey(key, file));
	}
	/** Register a local key path or an imported private-key body. */
	createKey(payload) {
		const name = requiredKeyName(payload.name);
		const source = payload.source ?? "path";
		if (source !== "path" && source !== "inline") throw new Error("key source must be path or inline");
		const file = this.load();
		const now = Date.now();
		const entry = {
			id: randomUUID(),
			name,
			source,
			...source === "path" ? { path: requiredKeyPath(payload.path) } : { privateKey: requiredPrivateKey(payload.privateKey) },
			passphrase: typeof payload.passphrase === "string" && payload.passphrase !== "" ? payload.passphrase : void 0,
			note: typeof payload.note === "string" ? payload.note.trim() || void 0 : void 0,
			createdAt: now,
			updatedAt: now
		};
		const nextFile = {
			version: file.version,
			hosts: file.hosts,
			keys: [...file.keys ?? [], entry]
		};
		this.save(nextFile);
		return this.summarizeKey(entry, nextFile);
	}
	/** Omitted fields and a blank passphrase preserve stored values. */
	updateKey(id, patch) {
		const file = this.load();
		const keys = file.keys ?? [];
		const index = keys.findIndex((candidate) => candidate.id === id);
		if (index < 0) throw new Error(`managed key '${id}' not found`);
		const entry = keys[index];
		const nextName = patch.name !== void 0 ? requiredKeyName(patch.name) : entry.name;
		const nextSource = patch.source ?? entry.source;
		if (nextSource !== "path" && nextSource !== "inline") throw new Error("key source must be path or inline");
		const nextPath = nextSource === "path" ? patch.path !== void 0 ? requiredKeyPath(patch.path) : entry.source === "path" ? entry.path : requiredKeyPath(void 0) : void 0;
		const nextPrivateKey = nextSource === "inline" ? patch.privateKey !== void 0 ? requiredPrivateKey(patch.privateKey) : entry.source === "inline" ? entry.privateKey : requiredPrivateKey(void 0) : void 0;
		const nextPassphrase = patch.passphrase !== void 0 ? patch.passphrase === null || patch.passphrase === "" ? void 0 : patch.passphrase : entry.passphrase;
		const nextNote = patch.note !== void 0 ? typeof patch.note === "string" ? patch.note.trim() || void 0 : void 0 : entry.note;
		const nextEntry = {
			...entry,
			name: nextName,
			source: nextSource,
			path: nextPath,
			privateKey: nextPrivateKey,
			passphrase: nextPassphrase,
			note: nextNote,
			updatedAt: Date.now()
		};
		const nextFile = {
			version: file.version,
			hosts: file.hosts,
			keys: keys.map((candidate, candidateIndex) => candidateIndex === index ? nextEntry : candidate)
		};
		this.save(nextFile);
		return this.summarizeKey(nextEntry, nextFile);
	}
	/** Delete only the managed reference; host auth.keyPath values remain untouched. */
	deleteKey(id) {
		const file = this.load();
		const keys = file.keys ?? [];
		const index = keys.findIndex((candidate) => candidate.id === id);
		if (index < 0) throw new Error(`managed key '${id}' not found`);
		const nextFile = {
			version: file.version,
			hosts: file.hosts,
			keys: keys.filter((_, candidateIndex) => candidateIndex !== index)
		};
		this.save(nextFile);
	}
	/** Resolve a transient managed-key selection into the host's runtime key material. */
	resolveManagedKey(payload) {
		if (payload.managedKeyId === void 0) return payload;
		if (typeof payload.managedKeyId !== "string" || payload.managedKeyId === "") throw new Error("managedKeyId must be a non-empty string");
		if (payload.auth !== void 0 && payload.auth.kind !== "key") throw new Error("managedKeyId requires key auth");
		const key = this.load().keys?.find((candidate) => candidate.id === payload.managedKeyId);
		if (key === void 0) throw new Error(`managed key '${payload.managedKeyId}' not found`);
		const { managedKeyId: _managedKeyId, ...rest } = payload;
		return {
			...rest,
			auth: {
				...payload.auth,
				kind: "key",
				keyPath: key.source === "path" ? key.path : void 0,
				privateKey: key.source === "inline" ? key.privateKey : void 0,
				managedKeyId: key.id,
				passphrase: key.passphrase ?? ""
			}
		};
	}
	summarizeKey(key, file) {
		const resolvedPath = key.path === void 0 ? void 0 : expandHome(key.path);
		const source = key.source ?? "path";
		const usedBy = file.hosts.filter((host) => host.auth.kind === "key" && (host.auth.managedKeyId === key.id || resolvedPath !== void 0 && host.auth.keyPath !== void 0 && host.auth.keyPath !== "" && expandHome(host.auth.keyPath) === resolvedPath)).map((host) => host.alias);
		return {
			id: key.id,
			name: key.name,
			source,
			...key.path !== void 0 ? { path: key.path } : {},
			hasPrivateKey: source === "inline" && key.privateKey !== void 0,
			hasPassphrase: key.passphrase !== void 0 && key.passphrase !== "",
			note: key.note,
			exists: source === "inline" ? key.privateKey !== void 0 : resolvedPath !== void 0 && existsSync(resolvedPath),
			usedBy,
			createdAt: key.createdAt,
			updatedAt: key.updatedAt
		};
	}
	/**
	* Import single-pattern Host blocks, expanding Include and preserving
	* ProxyCommand. Skip Match, wildcard, invalid, and existing aliases with a
	* reason; a missing HostName falls back to the pattern.
	*/
	importFromSshConfig() {
		const configPath = this.sshConfigOverride ?? sshConfigPath();
		if (!existsSync(configPath)) return {
			parsed: 0,
			added: 0,
			skipped: 0,
			skippedBlocks: []
		};
		const { blocks, skipped } = readSshConfigBlocks(configPath);
		const skippedBlocks = [...skipped];
		const skippedNames = new Set(skipped.map((block) => block.name));
		const skip = (name, reason) => {
			if (name === "" || skippedNames.has(name)) return;
			skippedNames.add(name);
			skippedBlocks.push({
				name,
				reason
			});
		};
		const file = this.load();
		const existingAliases = new Set(file.hosts.map((entry) => entry.alias));
		const addedEntries = [];
		const now = Date.now();
		for (const block of blocks) {
			const pattern = block.pattern.split(/\s+/)[0];
			if (pattern.includes("*") || pattern.includes("?")) {
				skip(pattern, "wildcard");
				continue;
			}
			if (existingAliases.has(pattern)) {
				skip(pattern, "existing");
				continue;
			}
			const payload = {
				alias: pattern,
				host: block.props.hostname !== void 0 && block.props.hostname !== "" ? block.props.hostname : pattern,
				port: block.props.port !== void 0 ? Number.parseInt(block.props.port, 10) : 22,
				user: block.props.user ?? process.env.USER ?? "root",
				auth: {
					kind: block.props.identityfile !== void 0 ? "key" : block.props.identityagent !== void 0 && block.props.identityagent.toLowerCase() !== "none" ? "agent" : "password",
					keyPath: block.props.identityfile,
					password: block.props.password,
					agentPath: block.props.identityagent !== void 0 && block.props.identityagent.toLowerCase() !== "none" ? normalizeAgentPath(block.props.identityagent) : void 0
				},
				proxyJump: block.props.proxyjump !== void 0 ? block.props.proxyjump.split(",").map((hop) => hop.trim()).filter((hop) => hop !== "") : [],
				proxyCommand: block.props.proxycommand,
				description: block.props.description,
				environment: block.props.environment,
				tags: (block.props.tags ?? "").split(",").map((tag) => tag.trim()).filter((tag) => tag !== ""),
				location: block.props.location,
				forwardAgent: parseForwardAgentValue(block.props.forwardagent)
			};
			try {
				const entry = buildValidatedHostEntry(payload, now);
				existingAliases.add(entry.alias);
				addedEntries.push(entry);
			} catch {
				skip(pattern, "invalid");
			}
		}
		if (addedEntries.length > 0) {
			const nextFile = {
				version: file.version,
				hosts: [...file.hosts, ...addedEntries],
				...file.keys !== void 0 ? { keys: file.keys } : {}
			};
			this.save(nextFile);
		}
		return {
			parsed: blocks.length,
			added: addedEntries.length,
			skipped: skippedBlocks.length,
			skippedBlocks
		};
	}
	/** Cache parsed store data by file identity; every save invalidates it. */
	cache;
	load() {
		let stats;
		try {
			stats = statSync(this.path);
		} catch {
			this.cache = void 0;
			return {
				version: FORMAT_VERSION,
				hosts: []
			};
		}
		if (this.cache !== void 0 && this.cache.mtimeMs === stats.mtimeMs && this.cache.size === stats.size) return this.cache.file;
		const parsed = this.readStored();
		if (parsed === void 0) return {
			version: FORMAT_VERSION,
			hosts: []
		};
		const hydrated = this.hydrate(parsed);
		if (hydrated.legacy) {
			this.writeStored(this.dehydrate(hydrated.file));
			this.cache = void 0;
			return hydrated.file;
		}
		this.cache = {
			mtimeMs: stats.mtimeMs,
			size: stats.size,
			file: hydrated.file
		};
		return hydrated.file;
	}
	readStored() {
		try {
			const parsed = JSON.parse(readFileSync(this.path, "utf8"));
			if (typeof parsed !== "object" || parsed === null || !Array.isArray(parsed.hosts)) throw new Error("store file shape invalid");
			return parsed;
		} catch {
			this.cache = void 0;
			try {
				renameSync(this.path, `${this.path}.corrupt-${Date.now()}`);
			} catch {}
			return;
		}
	}
	storedHosts(query) {
		const hosts = this.readStored()?.hosts ?? [];
		const needle = query?.trim().toLowerCase();
		if (needle === void 0 || needle === "") return [...hosts];
		return hosts.filter((entry) => entry.alias.toLowerCase().includes(needle) || (entry.description ?? "").toLowerCase().includes(needle) || entry.host.toLowerCase().includes(needle) || entry.tags.some((tag) => tag.toLowerCase().includes(needle)));
	}
	save(file) {
		this.writeStored(this.dehydrate(file));
	}
	hydrate(stored) {
		const state = { legacy: false };
		const hosts = stored.hosts.map((host) => ({
			...host,
			auth: {
				...host.auth,
				password: this.readSecret(host.auth.password, `host:${host.alias}:password`, state),
				passphrase: this.readSecret(host.auth.passphrase, `host:${host.alias}:passphrase`, state),
				privateKey: this.readSecret(host.auth.privateKey, `host:${host.alias}:private-key`, state)
			}
		}));
		const keys = stored.keys?.map((key) => ({
			...key,
			source: key.source ?? "path",
			passphrase: this.readSecret(key.passphrase, `key:${key.id}:passphrase`, state),
			privateKey: this.readSecret(key.privateKey, `key:${key.id}:private-key`, state)
		}));
		return {
			file: {
				version: FORMAT_VERSION,
				hosts,
				...keys !== void 0 ? { keys } : {}
			},
			legacy: state.legacy
		};
	}
	dehydrate(file) {
		return {
			version: FORMAT_VERSION,
			hosts: file.hosts.map((host) => ({
				...host,
				auth: {
					...host.auth,
					password: this.writeSecret(host.auth.password, `host:${host.alias}:password`),
					passphrase: this.writeSecret(host.auth.passphrase, `host:${host.alias}:passphrase`),
					privateKey: this.writeSecret(host.auth.privateKey, `host:${host.alias}:private-key`)
				}
			})),
			...file.keys !== void 0 ? { keys: file.keys.map((key) => ({
				...key,
				passphrase: this.writeSecret(key.passphrase, `key:${key.id}:passphrase`),
				privateKey: this.writeSecret(key.privateKey, `key:${key.id}:private-key`)
			})) } : {}
		};
	}
	readSecret(value, context, state) {
		if (value === void 0) return void 0;
		if (typeof value === "string") {
			state.legacy = true;
			return value;
		}
		if (!isSecretEnvelope(value)) throw new Error("stored SSH secret envelope is invalid");
		return this.vault.decrypt(value, context);
	}
	writeSecret(value, context) {
		return value === void 0 ? void 0 : this.vault.encrypt(value, context);
	}
	writeStored(file) {
		const dir = dirname(this.path);
		if (!existsSync(dir)) mkdirSync(dir, {
			recursive: true,
			mode: 448
		});
		const tmp = `${this.path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
		try {
			writeFileSync(tmp, JSON.stringify(file, null, 2) + "\n", {
				encoding: "utf8",
				mode: 384
			});
			renameSync(tmp, this.path);
		} catch (error) {
			try {
				unlinkSync(tmp);
			} catch {}
			throw error;
		}
		this.cache = void 0;
	}
};
/** Trim an agent path, expand `~`, and resolve the SSH_AUTH_SOCK token. */
function normalizeAgentPath(agentPath) {
	const trimmed = agentPath?.trim();
	if (trimmed === void 0 || trimmed === "") return void 0;
	if (trimmed === "SSH_AUTH_SOCK" || trimmed === "$SSH_AUTH_SOCK") {
		const sock = process.env.SSH_AUTH_SOCK;
		return sock !== void 0 && sock !== "" ? sock : void 0;
	}
	return expandHome(trimmed);
}
/** Trim ProxyCommand and treat empty or OpenSSH `none` as an explicit clear. */
function normalizeProxyCommand(raw) {
	const trimmed = raw?.trim();
	if (trimmed === void 0 || trimmed === "") return void 0;
	if (trimmed.toLowerCase() === "none") return void 0;
	return trimmed;
}
/**
* Enable forwarding only for explicit yes/true/on. Unknown values leave it
* off without discarding the Host block.
*/
function parseForwardAgentValue(raw) {
	const value = raw?.trim().toLowerCase();
	return value === "yes" || value === "true" || value === "on";
}
function requiredKeyName(value) {
	if (typeof value !== "string" || value.trim() === "") throw new Error("key name is required");
	return value.trim();
}
function requiredKeyPath(value) {
	if (typeof value !== "string" || value.trim() === "") throw new Error("key path is required");
	const path = expandHome(value.trim());
	if (!isAbsolute(path)) throw new Error("key path must be absolute");
	return path;
}
function privateKeyError(value) {
	if (Buffer.byteLength(value, "utf8") > MAX_PRIVATE_KEY_BYTES) return "private key is too large";
	if (!/-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/.test(value)) return "private key must be PEM or OpenSSH encoded";
}
function normalizePrivateKey(value) {
	const trimmed = value?.trim();
	if (trimmed === void 0 || trimmed === "") return void 0;
	const error = privateKeyError(trimmed);
	if (error !== void 0) throw new Error(error);
	return trimmed;
}
function requiredPrivateKey(value) {
	const key = normalizePrivateKey(typeof value === "string" ? value : void 0);
	if (key === void 0) throw new Error("private key is required");
	return key;
}
function expandHome(path) {
	if (path === "~") return homedir();
	if (path.startsWith("~/")) return join(homedir(), path.slice(2));
	return path;
}
//#endregion
//#region src/engine/proxy-command.ts
/**
* Run the user's ProxyCommand with Host privileges and expose its stdio as the
* ssh2 transport, matching ssh(1)'s trust for the same configuration line.
*/
const KILL_GRACE_MS = 2e3;
/** Expand ProxyCommand tokens; unknown `%X` sequences remain verbatim. */
function expandProxyTokens(command, target) {
	return command.replace(/%[hprn%]/g, (token) => {
		switch (token) {
			case "%h": return target.host;
			case "%p": return String(target.port);
			case "%r": return target.user;
			case "%n": return target.alias;
			default: return "%";
		}
	});
}
/** Use the user's shell with `-c` on POSIX and cmd.exe with verbatim arguments on Windows. */
function spawnSpec(command) {
	if (process.platform === "win32") return {
		file: process.env.ComSpec ?? "cmd.exe",
		args: [
			"/d",
			"/s",
			"/c",
			"\"" + command + "\""
		],
		windowsVerbatimArguments: true
	};
	return {
		file: process.env.SHELL ?? "/bin/sh",
		args: ["-c", command]
	};
}
/**
* Bridge the command's stdio into a Duplex. Destroy it with exit status and
* stderr tail on spawn failure or pre-handshake exit instead of waiting for
* ssh2's ready timeout.
*/
function startProxyCommand(rawCommand, target) {
	const spec = spawnSpec(expandProxyTokens(rawCommand, target));
	const child = spawn(spec.file, spec.args, {
		stdio: [
			"pipe",
			"pipe",
			"pipe"
		],
		windowsHide: true,
		...spec.windowsVerbatimArguments === true ? { windowsVerbatimArguments: true } : {},
		...process.platform === "win32" ? {} : { detached: true }
	});
	let stderr = "";
	child.stderr?.on("data", (chunk) => {
		stderr = (stderr + chunk.toString("utf8")).slice(-4096);
	});
	let killed = false;
	let exited = false;
	let escalateTimer;
	const clearEscalate = () => {
		if (escalateTimer === void 0) return;
		clearTimeout(escalateTimer);
		escalateTimer = void 0;
	};
	const kill = () => {
		if (killed || exited || child.exitCode !== null || child.signalCode !== null) return;
		killed = true;
		const pid = child.pid;
		const group = process.platform !== "win32" && pid !== void 0;
		try {
			if (group) process.kill(-pid, "SIGTERM");
			else child.kill();
		} catch {}
		escalateTimer = setTimeout(() => {
			escalateTimer = void 0;
			if (exited || child.exitCode !== null || child.signalCode !== null) return;
			try {
				if (group) process.kill(-pid, "SIGKILL");
				else child.kill("SIGKILL");
			} catch {}
		}, KILL_GRACE_MS);
		escalateTimer.unref();
	};
	function formatExitError(code, signal, stderrDetail) {
		const status = signal !== null ? "signal " + signal : "code " + String(code ?? "unknown");
		const detail = stderrDetail.trim();
		return /* @__PURE__ */ new Error("ProxyCommand exited (" + status + ")" + (detail === "" ? "" : ": " + detail));
	}
	const stream = new Duplex({
		read() {
			child.stdout?.resume();
		},
		write(chunk, _encoding, callback) {
			const stdin = child.stdin;
			if (stream.destroyed || stdin === null || stdin.destroyed) {
				callback(/* @__PURE__ */ new Error("ProxyCommand stdin is already closed"));
				return;
			}
			stdin.write(chunk, (err) => {
				if (!err) {
					callback();
					return;
				}
				if (child.exitCode !== null && child.exitCode !== 0 || child.signalCode !== null) {
					const exitErr = formatExitError(child.exitCode, child.signalCode, stderr);
					fail(exitErr);
					callback(exitErr);
					return;
				}
				let resolved = false;
				const onExit = (code, signal) => {
					if (resolved) return;
					resolved = true;
					clearTimeout(timer);
					const exitErr = code !== null && code !== 0 || signal !== null ? formatExitError(code, signal, stderr) : /* @__PURE__ */ new Error("ProxyCommand transport write failed: " + err.message);
					fail(exitErr);
					callback(exitErr);
				};
				const timer = setTimeout(() => {
					if (resolved) return;
					resolved = true;
					child.removeListener("exit", onExit);
					const transportErr = /* @__PURE__ */ new Error("ProxyCommand transport write failed: " + err.message);
					fail(transportErr);
					callback(transportErr);
				}, 200);
				timer.unref();
				child.once("exit", onExit);
			});
		},
		final(callback) {
			const stdin = child.stdin;
			if (stdin === null || stdin.destroyed) {
				callback();
				return;
			}
			stdin.end((err) => {
				if (err) callback(/* @__PURE__ */ new Error("ProxyCommand transport close failed: " + err.message));
				else callback();
			});
		},
		destroy(error, callback) {
			kill();
			callback(error);
		}
	});
	stream.on("error", () => {});
	let failed = false;
	const fail = (error) => {
		if (failed || stream.destroyed) return;
		failed = true;
		stream.destroy(error);
	};
	let stdoutEnded = false;
	const finishIfClean = () => {
		if (exited && stdoutEnded && !failed && !stream.destroyed) stream.push(null);
	};
	child.stdout?.on("data", (chunk) => {
		if (stream.push(chunk) === false) child.stdout?.pause();
	});
	child.stdout?.on("end", () => {
		stdoutEnded = true;
		finishIfClean();
	});
	child.stdout?.on("error", (error) => {
		fail(/* @__PURE__ */ new Error("ProxyCommand stdout error: " + error.message));
	});
	let stdinErrorPending = false;
	child.stdin?.on("error", (error) => {
		if (child.exitCode !== null && child.exitCode !== 0 || child.signalCode !== null) {
			fail(formatExitError(child.exitCode, child.signalCode, stderr));
			return;
		}
		if (exited || child.exitCode !== null || stdinErrorPending || failed || stream.destroyed) return;
		stdinErrorPending = true;
		const onExit = (code, signal) => {
			stdinErrorPending = false;
			clearTimeout(timer);
			if (code !== null && code !== 0 || signal !== null) fail(formatExitError(code, signal, stderr));
		};
		const timer = setTimeout(() => {
			stdinErrorPending = false;
			child.removeListener("exit", onExit);
			fail(/* @__PURE__ */ new Error("ProxyCommand transport error: " + error.message));
		}, 200);
		timer.unref();
		child.once("exit", onExit);
	});
	child.on("error", (error) => {
		clearEscalate();
		fail(/* @__PURE__ */ new Error("ProxyCommand could not start: " + error.message));
	});
	child.on("exit", (code, signal) => {
		exited = true;
		clearEscalate();
		if (code !== null && code !== 0 || signal !== null) {
			fail(formatExitError(code, signal, stderr));
			return;
		}
		finishIfClean();
	});
	return {
		stream,
		child
	};
}
//#endregion
//#region src/engine/connection-pool.ts
/** Default pre-ready ceiling; PAM/LDAP authentication can exceed shorter limits. */
const DEFAULT_CONNECT_TIMEOUT_MS = 3e4;
const DEFAULTS = {
	idleTimeoutMs: 30 * 6e4,
	connectTimeoutMs: DEFAULT_CONNECT_TIMEOUT_MS,
	keepaliveIntervalMs: 15e3,
	maxOutputBytes: 2 * 1024 * 1024,
	defaultExecTimeoutMs: 6e4,
	defaultMaxWorkers: 8,
	sftpConcurrency: 8
};
function buildConnectConfig(entry, sock, opts) {
	const config = {
		host: entry.host,
		port: entry.port,
		username: entry.user,
		readyTimeout: opts.connectTimeoutMs,
		keepaliveInterval: opts.keepaliveIntervalMs,
		keepaliveCountMax: 3,
		tryKeyboard: true
	};
	if (sock !== void 0) config.sock = sock;
	if (entry.auth.kind === "password") config.password = entry.auth.password;
	else if (entry.auth.kind === "agent") {
		const agentPath = resolveAgentPath(entry.auth.agentPath);
		if (agentPath === void 0) throw new Error("ssh-agent is not available: set SSH_AUTH_SOCK or configure an agent path (use 'pageant' for PuTTY Pageant on Windows)");
		config.agent = agentPath;
	} else {
		if (entry.auth.privateKey !== void 0) config.privateKey = entry.auth.privateKey;
		else {
			const keyPath = entry.auth.keyPath === void 0 ? void 0 : expandHome(entry.auth.keyPath);
			if (keyPath === void 0 || !existsSync(keyPath)) throw new Error("private key not found: " + (entry.auth.keyPath ?? "(unset)"));
			config.privateKey = readFileSync(keyPath, "utf8");
		}
		if (entry.auth.passphrase !== void 0 && entry.auth.passphrase !== "") config.passphrase = entry.auth.passphrase;
	}
	if (entry.forwardAgent === true) {
		const agentPath = typeof config.agent === "string" ? config.agent : resolveForwardAgentPath(entry.auth.agentPath);
		if (agentPath === void 0) throw new Error("agent forwarding is enabled for this host but no ssh-agent endpoint is available: set SSH_AUTH_SOCK, start Pageant on Windows, or configure an agent path");
		config.agent = agentPath;
		config.agentForward = true;
	}
	return config;
}
/** Native Windows OpenSSH agent pipe; ssh2 accepts it as a real endpoint, while `pageant` remains explicit. */
const WINDOWS_AGENT_PIPE = "\\\\.\\pipe\\openssh-ssh-agent";
function resolveAgentPath(agentPath) {
	const explicit = normalizeAgentPath(agentPath);
	if (explicit !== void 0) return explicit;
	const sock = process.env.SSH_AUTH_SOCK;
	if (sock !== void 0 && sock !== "") return sock;
	if (process.platform === "win32") return WINDOWS_AGENT_PIPE;
}
/**
* Resolve forwarding through the configured path, SSH_AUTH_SOCK, then the
* Windows OpenSSH pipe. Sharing authentication resolution keeps signing and
* auth on one agent.
*/
function resolveForwardAgentPath(agentPath) {
	return resolveAgentPath(agentPath);
}
/** Name the stalled phase because ssh2 reports one generic pre-ready timeout. */
function readyTimeoutMessage(timeoutMs, handshakeComplete) {
	const budget = typeof timeoutMs === "number" && timeoutMs > 0 ? " after " + timeoutMs + " ms" : "";
	return handshakeComplete ? "SSH authentication timed out" + budget + ": TCP connect and key exchange completed, but the server did not finish authenticating the user - raise the dsh-ssh connectTimeoutMs setting if this host is slow" : "SSH connection timed out" + budget + " before key exchange completed: TCP connect or the SSH key exchange did not finish - raise the dsh-ssh connectTimeoutMs setting if this host is slow";
}
/** Match ssh2's stable timeout level rather than its reused message text. */
function isReadyTimeout(error) {
	return error.level === "client-timeout";
}
function connectClient(config, onKeyboardInteractive) {
	return new Promise((resolve, reject) => {
		const client = new Client();
		let settled = false;
		let handshakeComplete = false;
		const fail = (error) => {
			if (settled) return;
			settled = true;
			const sock = config.sock;
			if (sock !== void 0 && typeof sock.destroy === "function") try {
				sock.destroy();
			} catch {}
			try {
				client.destroy();
			} catch {}
			const cause = error instanceof Error ? error : new Error(String(error));
			reject(isReadyTimeout(cause) ? new Error(readyTimeoutMessage(config.readyTimeout, handshakeComplete)) : cause);
		};
		const onPreReadyClose = () => {
			fail(/* @__PURE__ */ new Error("SSH connection closed before ready"));
		};
		client.once("handshake", () => {
			handshakeComplete = true;
		});
		client.once("ready", () => {
			if (settled) return;
			settled = true;
			client.removeListener?.("close", onPreReadyClose);
			resolve(client);
		});
		client.once("close", onPreReadyClose);
		client.on("keyboard-interactive", (name, instructions, instructionsLang, prompts, finish) => {
			if (onKeyboardInteractive !== void 0) {
				onKeyboardInteractive(name, instructions, instructionsLang, prompts.map((p) => ({
					prompt: p.prompt,
					echo: Boolean(p.echo)
				})), finish);
				return;
			}
			if (config.password !== void 0 && prompts.length > 0 && prompts.every((p) => /password/i.test(p.prompt))) {
				finish(prompts.map(() => config.password));
				return;
			}
			fail(/* @__PURE__ */ new Error("Authentication failed (keyboard-interactive): " + (prompts.map((p) => p.prompt.trim()).join(", ") || "unsupported interactive challenge")));
		});
		client.on("error", fail);
		try {
			client.connect(config);
		} catch (error) {
			fail(error);
		}
	});
}
/** Truncate to a UTF-8 byte budget without splitting a code point. */
function sliceUtf8ToBytes(text, maxBytes) {
	if (maxBytes <= 0 || text === "") return "";
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	let bytes = 0;
	let end = 0;
	for (const char of text) {
		const code = char.codePointAt(0);
		const charBytes = code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4;
		if (bytes + charBytes > maxBytes) break;
		bytes += charBytes;
		end += char.length;
	}
	return text.slice(0, end);
}
function appendDecodedOutput(target, decoded, maxBytes) {
	if (target.truncated || decoded === "") return;
	const usedBytes = target.bytes ?? Buffer.byteLength(target.text, "utf8");
	const decodedBytes = Buffer.byteLength(decoded, "utf8");
	if (usedBytes + decodedBytes > maxBytes) {
		const cut = sliceUtf8ToBytes(decoded, maxBytes - usedBytes);
		target.text += cut + "…[output truncated]";
		target.bytes = maxBytes;
		target.truncated = true;
		return;
	}
	target.text += decoded;
	target.bytes = usedBytes + decodedBytes;
}
function appendOutput(target, chunk, maxBytes, decoder) {
	if (target.truncated) return;
	appendDecodedOutput(target, decoder !== void 0 ? decoder.write(chunk) : chunk.toString("utf8"), maxBytes);
}
function proxyTargetOf(entry) {
	return {
		host: entry.host,
		port: entry.port,
		user: entry.user,
		alias: entry.alias
	};
}
/** Parse `[user@]host[:port]`; IPv6 literals must be bracketed. */
function parseJumpSpec(spec) {
	const trimmed = spec.trim();
	if (trimmed === "") return void 0;
	const at = trimmed.lastIndexOf("@");
	const user = at >= 0 ? trimmed.slice(0, at) : void 0;
	const rest = at >= 0 ? trimmed.slice(at + 1) : trimmed;
	if (rest === "") return void 0;
	let host = rest;
	let portText;
	if (rest.startsWith("[")) {
		const end = rest.indexOf("]");
		if (end < 0) return void 0;
		host = rest.slice(1, end);
		const tail = rest.slice(end + 1);
		if (tail.startsWith(":")) portText = tail.slice(1);
		else if (tail !== "") return void 0;
	} else {
		const colon = rest.indexOf(":");
		if (colon >= 0) {
			host = rest.slice(0, colon);
			portText = rest.slice(colon + 1);
		}
	}
	if (host === "") return void 0;
	let port;
	if (portText !== void 0) {
		port = Number(portText);
		if (!Number.isInteger(port) || port < 1 || port > 65535) return void 0;
	}
	return {
		host,
		...port !== void 0 ? { port } : {},
		...user !== void 0 && user !== "" ? { user } : {}
	};
}
/**
* Resolve an alias through its stored entry and any other value as an ad-hoc
* address using the target's credentials. Address hops never inherit the
* target's agent-forwarding opt-in.
*/
function resolveHop(engine, entry, spec) {
	const configured = engine.store.find(spec);
	if (configured !== void 0) return configured;
	const parsed = parseJumpSpec(spec);
	if (parsed === void 0) throw new Error("proxyJump '" + spec + "' is neither a configured alias nor a [user@]host[:port] address");
	const now = Date.now();
	return {
		alias: spec,
		host: parsed.host,
		port: parsed.port ?? 22,
		user: parsed.user ?? process.env.USER ?? entry.user,
		auth: entry.auth,
		proxyJump: [],
		tags: [],
		createdAt: now,
		updatedAt: now
	};
}
/**
* Connect each jump in order, then the target. A ProxyCommand transports its
* own host, so seed the chain from the target or first hop that declares one.
*/
async function connectChain(engine, entry, onKeyboardInteractive) {
	const hops = [];
	const chain = entry.proxyJump;
	if (chain.length > 0 && entry.proxyCommand !== void 0) throw new Error("entry '" + entry.alias + "' declares both proxyCommand and proxyJump — pick one transport per host");
	const transports = [];
	const startTransport = (owner) => {
		const { stream } = startProxyCommand(owner.proxyCommand, proxyTargetOf(owner));
		transports.push(stream);
		return stream;
	};
	let sock = entry.proxyCommand !== void 0 ? startTransport(entry) : void 0;
	try {
		for (let index = 0; index < chain.length; index += 1) {
			const spec = chain[index];
			const hop = resolveHop(engine, entry, spec);
			if (index > 0 && hop.proxyCommand !== void 0) throw new Error("proxyJump hop '" + spec + "' declares a proxyCommand, which is only supported on the first hop");
			const hopSock = index === 0 && hop.proxyCommand !== void 0 ? startTransport(hop) : sock;
			let hopClient;
			try {
				hopClient = await connectClient(buildConnectConfig(hop, hopSock, engine.opts), onKeyboardInteractive);
			} catch (error) {
				throw new Error("proxyJump hop '" + spec + "' (" + hop.user + "@" + hop.host + ":" + hop.port + "): " + (error instanceof Error ? error.message : String(error)), { cause: error });
			}
			hops.push(hopClient);
			const next = index + 1 < chain.length ? resolveHop(engine, entry, chain[index + 1]) : void 0;
			const nextHost = next !== void 0 ? next.host : entry.host;
			const nextPort = next !== void 0 ? next.port : entry.port;
			sock = await new Promise((resolve, reject) => {
				hopClient.forwardOut("127.0.0.1", 0, nextHost, nextPort, (error, stream) => {
					if (error !== void 0) reject(/* @__PURE__ */ new Error("proxyJump hop '" + spec + "' could not forward to " + nextHost + ":" + nextPort + ": " + error.message));
					else resolve(stream);
				});
			});
		}
	} catch (error) {
		for (const client of hops) client.end();
		for (const stream of transports) try {
			stream.destroy();
		} catch {}
		throw error;
	}
	let target;
	try {
		target = await connectClient(buildConnectConfig(entry, sock, engine.opts), onKeyboardInteractive);
		return {
			client: target,
			hops
		};
	} catch (error) {
		for (const client of hops) client.end();
		for (const stream of transports) try {
			stream.destroy();
		} catch {}
		if (target !== void 0) try {
			target.destroy();
		} catch {}
		throw error;
	}
}
const poolLifecycles = /* @__PURE__ */ new WeakMap();
function lifecycleOf(engine) {
	let state = poolLifecycles.get(engine);
	if (state === void 0) {
		state = {
			disposed: false,
			generations: /* @__PURE__ */ new Map()
		};
		poolLifecycles.set(engine, state);
	}
	return state;
}
/** Prevent an in-flight acquire under stale config from entering the pool after completion. */
function invalidateAlias(engine, alias) {
	const state = lifecycleOf(engine);
	state.generations.set(alias, (state.generations.get(alias) ?? 0) + 1);
	engine.acquireQueue.delete(alias);
}
/** Make in-flight acquires tear down instead of entering a disposed pool. */
function markPoolDisposed(engine) {
	const state = lifecycleOf(engine);
	state.disposed = true;
	engine.acquireQueue.clear();
}
/** Connect or reuse the pooled chain without pinning it. */
async function acquire(engine, alias) {
	if (lifecycleOf(engine).disposed) throw new Error("ssh engine has been disposed");
	const pending = engine.acquireQueue.get(alias);
	if (pending !== void 0) return pending;
	const task = doAcquire(engine, alias);
	engine.acquireQueue.set(alias, task);
	try {
		return await task;
	} finally {
		if (engine.acquireQueue.get(alias) === task) engine.acquireQueue.delete(alias);
	}
}
async function doAcquire(engine, alias) {
	const state = lifecycleOf(engine);
	if (state.disposed) throw new Error("ssh engine has been disposed");
	const gen = state.generations.get(alias) ?? 0;
	const entry = engine.store.find(alias);
	if (entry === void 0) throw new Error("alias '" + alias + "' not found — add it first");
	const { client, hops } = await connectChain(engine, entry);
	const record = {
		client,
		hops,
		idleAt: Date.now(),
		pinned: false,
		broken: false,
		inFlight: 0
	};
	if (state.disposed || (state.generations.get(alias) ?? 0) !== gen) {
		endRecordChain(record);
		throw new Error(state.disposed ? "ssh engine disposed while connecting '" + alias + "'" : "host '" + alias + "' configuration changed while connecting");
	}
	const markBroken = () => {
		record.broken = true;
	};
	const onTargetClosed = () => {
		record.broken = true;
		for (const hop of record.hops) try {
			hop.end();
		} catch {}
	};
	client.on("error", markBroken);
	client.on("close", onTargetClosed);
	for (const hop of hops) {
		hop.on("error", markBroken);
		hop.on("close", markBroken);
	}
	engine.pool.set(alias, record);
	return record;
}
/** Tear down only when the supplied record still owns the alias; a concurrent acquire may have replaced it. */
function disposeRecord(engine, alias, record) {
	const current = engine.pool.get(alias);
	if (record !== void 0 && current !== record) return;
	if (current === void 0) return;
	engine.pool.delete(alias);
	endRecordChain(current);
}
function endRecordChain(record) {
	try {
		record.client.end();
	} catch {}
	for (const hop of record.hops) try {
		hop.end();
	} catch {}
}
/** Close idle connections while preserving pinned and in-flight records. */
function sweepPool(engine) {
	const cutoff = Date.now() - engine.opts.idleTimeoutMs;
	for (const [alias, record] of engine.pool) if (!record.pinned && record.inFlight === 0 && record.idleAt < cutoff) disposeRecord(engine, alias, record);
}
/** Read abort state through a call so TypeScript cannot narrow it across await. */
function isAborted(signal) {
	return signal?.aborted === true;
}
/** Race a promise against abort without leaving an unhandled rejection. */
function waitWithSignal(promise, signal) {
	if (signal === void 0) return promise;
	if (signal.aborted) {
		promise.catch(() => void 0);
		return Promise.reject(/* @__PURE__ */ new Error("command cancelled by the caller"));
	}
	return new Promise((resolve, reject) => {
		const onAbort = () => {
			promise.catch(() => void 0);
			reject(/* @__PURE__ */ new Error("command cancelled by the caller"));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then((value) => {
			signal.removeEventListener("abort", onAbort);
			resolve(value);
		}, (error) => {
			signal.removeEventListener("abort", onAbort);
			reject(error);
		});
	});
}
async function withClient(engine, alias, fn, attempts = 3, signal) {
	let lastError;
	for (let attempt = 1; attempt <= attempts; attempt += 1) {
		if (isAborted(signal)) throw new Error("command cancelled by the caller");
		let record = engine.pool.get(alias);
		if (record === void 0 || record.broken) {
			if (record !== void 0) disposeRecord(engine, alias, record);
			record = await waitWithSignal(acquire(engine, alias), signal);
		}
		record.idleAt = Date.now();
		record.inFlight += 1;
		try {
			const result = await fn(record.client);
			record.idleAt = Date.now();
			return result;
		} catch (error) {
			lastError = error;
			if (isAborted(signal)) throw error;
			if (!record.broken) throw error;
			disposeRecord(engine, alias, record);
		} finally {
			record.inFlight -= 1;
		}
	}
	throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
async function execCommand(engine, alias, command, timeoutMs, signal) {
	const started = Date.now();
	if (isAborted(signal)) return {
		success: false,
		exitCode: null,
		timedOut: false,
		stdout: "",
		stderr: "",
		durationMs: Date.now() - started,
		error: "command cancelled by the caller"
	};
	const budget = timeoutMs !== void 0 && timeoutMs > 0 ? timeoutMs : engine.opts.defaultExecTimeoutMs;
	try {
		return await withClient(engine, alias, async (client) => {
			return await new Promise((resolve, reject) => {
				let aborted = signal !== void 0 && signal.aborted;
				let settled = false;
				const stdout = {
					text: "",
					truncated: false,
					bytes: 0
				};
				const stderr = {
					text: "",
					truncated: false,
					bytes: 0
				};
				const stdoutDecoder = new StringDecoder("utf8");
				const stderrDecoder = new StringDecoder("utf8");
				const flushDecoders = () => {
					const outTail = stdoutDecoder.end();
					if (outTail !== "") appendDecodedOutput(stdout, outTail, engine.opts.maxOutputBytes);
					const errTail = stderrDecoder.end();
					if (errTail !== "") appendDecodedOutput(stderr, errTail, engine.opts.maxOutputBytes);
				};
				let timer;
				let kill = () => {};
				const cancelledResult = () => ({
					success: false,
					exitCode: null,
					timedOut: false,
					stdout: stdout.text,
					stderr: stderr.text,
					durationMs: Date.now() - started,
					error: "command cancelled by the caller"
				});
				const settleCancelled = () => {
					if (settled) return;
					settled = true;
					if (timer !== void 0) clearTimeout(timer);
					signal?.removeEventListener("abort", onAbort);
					flushDecoders();
					resolve(cancelledResult());
				};
				const onAbort = () => {
					aborted = true;
					kill();
					settleCancelled();
				};
				if (aborted) {
					settleCancelled();
					return;
				}
				if (signal !== void 0) signal.addEventListener("abort", onAbort, { once: true });
				client.exec(command, (error, stream) => {
					if (error !== void 0) {
						signal?.removeEventListener("abort", onAbort);
						if (aborted) {
							settleCancelled();
							return;
						}
						reject(error);
						return;
					}
					kill = () => {
						try {
							stream.signal("KILL");
						} catch {}
						try {
							stream.close();
						} catch {}
					};
					if (aborted) {
						kill();
						settleCancelled();
						return;
					}
					let timedOut = false;
					const finish = () => {
						if (settled) return;
						settled = true;
						if (timer !== void 0) clearTimeout(timer);
						signal?.removeEventListener("abort", onAbort);
						flushDecoders();
						resolve({
							success: false,
							exitCode: null,
							timedOut,
							stdout: stdout.text,
							stderr: stderr.text,
							durationMs: Date.now() - started,
							error: timedOut ? "command timed out after " + budget + " ms" : void 0
						});
					};
					timer = setTimeout(() => {
						timedOut = true;
						try {
							stream.signal("KILL");
						} catch {}
						try {
							stream.close();
						} catch {}
						finish();
					}, budget);
					stream.on("data", (chunk) => appendOutput(stdout, chunk, engine.opts.maxOutputBytes, stdoutDecoder));
					stream.stderr.on("data", (chunk) => appendOutput(stderr, chunk, engine.opts.maxOutputBytes, stderrDecoder));
					stream.on("close", (code) => {
						if (settled) return;
						settled = true;
						if (timer !== void 0) clearTimeout(timer);
						signal?.removeEventListener("abort", onAbort);
						flushDecoders();
						if (aborted) {
							resolve(cancelledResult());
							return;
						}
						if (typeof code !== "number" && !timedOut) {
							reject(/* @__PURE__ */ new Error("ssh: connection lost mid-flight (channel closed without an exit status)"));
							return;
						}
						resolve({
							success: code === 0,
							exitCode: code,
							timedOut,
							stdout: stdout.text,
							stderr: stderr.text,
							durationMs: Date.now() - started
						});
					});
					stream.on("error", (streamError) => {
						if (settled) return;
						settled = true;
						if (timer !== void 0) clearTimeout(timer);
						signal?.removeEventListener("abort", onAbort);
						flushDecoders();
						if (aborted) {
							resolve(cancelledResult());
							return;
						}
						reject(streamError);
					});
				});
			});
		}, void 0, signal);
	} catch (error) {
		if (isAborted(signal)) return {
			success: false,
			exitCode: null,
			timedOut: false,
			stdout: "",
			stderr: "",
			durationMs: Date.now() - started,
			error: "command cancelled by the caller"
		};
		throw error;
	}
}
//#endregion
//#region src/engine/pty.ts
/** Open a standalone PTY connection so closing the shell cannot tear down pooled exec or tunnel traffic. */
async function openShell(engine, alias, size, onKeyboardInteractive) {
	const entry = engine.store.find(alias);
	if (entry === void 0) throw new Error("alias '" + alias + "' not found — add it first");
	const { client, hops } = await connectChain(engine, entry, onKeyboardInteractive);
	return await new Promise((resolve, reject) => {
		client.shell({
			term: "xterm-256color",
			cols: size.cols,
			rows: size.rows
		}, (error, stream) => {
			if (error !== void 0) {
				try {
					client.end();
				} catch {}
				for (const hop of hops) try {
					hop.end();
				} catch {}
				reject(error);
				return;
			}
			let tornDown = false;
			const teardown = () => {
				if (tornDown) return;
				tornDown = true;
				try {
					client.end();
				} catch {}
				for (const hop of hops) try {
					hop.end();
				} catch {}
			};
			const session = {
				send: (data) => {
					try {
						stream.write(data);
					} catch {}
				},
				resize: (cols, rows) => {
					try {
						stream.setWindow(rows, cols, rows, cols);
					} catch {}
				},
				close: () => {
					try {
						stream.close();
					} catch {}
					teardown();
				},
				pause: () => {
					try {
						stream.pause();
					} catch {}
				},
				resume: () => {
					try {
						stream.resume();
					} catch {}
				}
			};
			stream.on("data", (chunk) => {
				session.onData?.(chunk);
			});
			stream.on("close", (code) => {
				teardown();
				session.onExit?.(code);
			});
			stream.on("error", (streamError) => {
				teardown();
				session.onExit?.(null, streamError instanceof Error ? streamError.message : String(streamError));
			});
			resolve(session);
		});
	});
}
//#endregion
//#region src/engine/sftp.ts
function walkLocalDir(root) {
	const files = [];
	const visit = (dir) => {
		for (const name of readdirSync(dir)) {
			const full = join(dir, name);
			const stat = lstatSync(full);
			if (stat.isSymbolicLink()) continue;
			if (stat.isDirectory()) visit(full);
			else if (stat.isFile()) files.push(relative(root, full).replaceAll("\\", "/"));
		}
	};
	visit(root);
	return files;
}
async function upload(engine, alias, localPath, remotePath, recursive, onProgress) {
	if (!remotePath.startsWith("/")) throw new Error("remotePath must be an absolute path (got '" + remotePath + "')");
	const local = resolve(localPath);
	if (!existsSync(local)) throw new Error("local path not found: '" + localPath + "'");
	return withClient(engine, alias, (client) => withSftp(client, async (sftp) => {
		const stat = statSync(local);
		const ensuredDirs = /* @__PURE__ */ new Set();
		let files;
		if (stat.isDirectory()) {
			if (!recursive) throw new Error("'" + localPath + "' is a directory — enable recursive upload");
			files = walkLocalDir(local);
			await ensureRemoteDir(sftp, remotePath, ensuredDirs);
		} else {
			files = [""];
			await ensureRemoteDir(sftp, posix.dirname(remotePath), ensuredDirs);
		}
		let bytes = 0;
		const baseRemote = remotePath.replace(/\/$/, "");
		for (const rel of files) {
			const src = rel === "" ? local : join(local, rel);
			const remoteRel = rel.split(/[\\/]/).join("/");
			const dst = rel === "" ? remotePath : baseRemote + "/" + remoteRel;
			if (rel !== "") await ensureRemoteDir(sftp, posix.dirname(dst), ensuredDirs);
			await fastPut(sftp, src, dst, engine.opts.sftpConcurrency, onProgress);
			bytes += statSync(src).size;
		}
		return {
			bytes,
			files: files.length
		};
	}));
}
async function download(engine, alias, remotePath, localPath, onProgress, maxBytes) {
	return withClient(engine, alias, (client) => withSftp(client, async (sftp) => {
		const stat = await new Promise((resolve, reject) => {
			sftp.stat(remotePath, (error, stats) => error !== void 0 ? reject(error) : resolve(stats));
		});
		if (stat.isDirectory()) throw new Error("'" + remotePath + "' is a directory — directory download is not supported yet (download individual files)");
		if (maxBytes !== void 0 && typeof stat.size === "number" && stat.size > maxBytes) {
			const err = /* @__PURE__ */ new Error(`remote file exceeds maximum download size (${stat.size} > ${maxBytes} bytes)`);
			err.code = "ERR_DOWNLOAD_TOO_LARGE";
			throw err;
		}
		const local = resolve(localPath);
		if (!existsSync(dirname(local))) mkdirSync(dirname(local), { recursive: true });
		await fastGet(sftp, remotePath, local, engine.opts.sftpConcurrency, onProgress);
		const bytes = statSync(local).size;
		if (maxBytes !== void 0 && bytes > maxBytes) {
			const err = /* @__PURE__ */ new Error(`downloaded file exceeds maximum download size (${bytes} > ${maxBytes} bytes)`);
			err.code = "ERR_DOWNLOAD_TOO_LARGE";
			throw err;
		}
		return { bytes };
	}));
}
async function ls(engine, alias, path) {
	return withClient(engine, alias, (client) => withSftp(client, async (sftp) => {
		return await new Promise((resolve, reject) => {
			sftp.readdir(path, (error, list) => {
				if (error !== void 0) {
					reject(error);
					return;
				}
				resolve(list.map((item) => ({
					name: item.filename,
					type: item.attrs.isDirectory() ? "dir" : item.attrs.isFile() ? "file" : "other",
					size: item.attrs.size,
					mtimeMs: item.attrs.mtime * 1e3,
					mode: item.attrs.mode
				})));
			});
		});
	}));
}
/** Release each SFTP channel exactly once so transfers cannot exhaust sshd's MaxSessions cap. */
async function withSftp(client, run) {
	const sftp = await sftpChannel(client);
	let ended = false;
	const endOnce = () => {
		if (ended) return;
		ended = true;
		try {
			sftp.end();
		} catch {}
	};
	sftp.once("close", endOnce);
	try {
		return await run(sftp);
	} finally {
		endOnce();
	}
}
function sftpChannel(client) {
	return new Promise((resolve, reject) => {
		client.sftp((error, sftp) => error !== void 0 ? reject(error) : resolve(sftp));
	});
}
function normalizeRemoteDir(remote) {
	const cleaned = remote.replace(/\/+$/, "");
	return cleaned === "" ? "/" : cleaned;
}
function recordEnsuredPrefixes(segments, upToIndex, ensuredDirs) {
	if (ensuredDirs === void 0) return;
	for (let index = 0; index <= upToIndex; index += 1) ensuredDirs.add("/" + segments.slice(0, index + 1).join("/"));
}
function statRemote(sftp, path) {
	return new Promise((resolve) => {
		sftp.stat(path, (error) => {
			resolve(error === void 0);
		});
	});
}
function mkdirRemote(sftp, path) {
	return new Promise((resolve, reject) => {
		sftp.mkdir(path, (error) => {
			if (error !== void 0) reject(error);
			else resolve();
		});
	});
}
/** Create a remote directory chain with a stat fast path and an ensured-prefix cache. */
async function ensureRemoteDir(sftp, remote, ensuredDirs) {
	const normalized = normalizeRemoteDir(remote);
	if (normalized === "/" || ensuredDirs?.has(normalized) === true) return;
	const segments = normalized.slice(1).split("/").filter((segment) => segment !== "");
	if (segments.length === 0) return;
	if (segments.length > 1 && await statRemote(sftp, normalized)) {
		recordEnsuredPrefixes(segments, segments.length - 1, ensuredDirs);
		return;
	}
	for (let index = 0; index < segments.length; index += 1) {
		const current = "/" + segments.slice(0, index + 1).join("/");
		if (ensuredDirs?.has(current) === true) continue;
		if (!(segments.length > 1 && index === segments.length - 1) && await statRemote(sftp, current)) {
			ensuredDirs?.add(current);
			continue;
		}
		try {
			await mkdirRemote(sftp, current);
		} catch (error) {
			if (!await statRemote(sftp, current)) throw error;
		}
		ensuredDirs?.add(current);
	}
}
function fastTransfer(sftp, kind, src, dst, concurrency, onProgress) {
	return new Promise((resolve, reject) => {
		const file = kind === "put" ? dst : src;
		const finalSize = () => statSync(kind === "put" ? src : dst).size;
		let last = 0;
		let lastEmit = 0;
		let prevEmit = Date.now();
		if (kind === "put") onProgress?.({
			phase: "transferring",
			file,
			transferred: 0,
			total: statSync(src).size,
			percent: 0
		});
		const step = (transferred, _chunk, total) => {
			const now = Date.now();
			if (now - lastEmit < 100 && transferred < total) return;
			lastEmit = now;
			const windowSec = (now - prevEmit) / 1e3;
			onProgress?.({
				phase: "transferring",
				file,
				transferred,
				total,
				percent: total > 0 ? Math.round(transferred / total * 1e3) / 10 : 0,
				speedBps: windowSec > 0 ? Math.round((transferred - last) / windowSec) : void 0
			});
			prevEmit = now;
			last = transferred;
		};
		const done = (error) => {
			if (error !== void 0 && error !== null) {
				onProgress?.({
					phase: "error",
					file,
					transferred: 0,
					total: 0,
					percent: 0,
					error: String(error)
				});
				reject(error);
			} else {
				const size = finalSize();
				onProgress?.({
					phase: "done",
					file,
					transferred: size,
					total: size,
					percent: 100
				});
				resolve();
			}
		};
		if (kind === "put") sftp.fastPut(src, dst, {
			concurrency,
			step
		}, done);
		else sftp.fastGet(src, dst, {
			concurrency,
			step
		}, done);
	});
}
function fastPut(sftp, src, dst, concurrency, onProgress) {
	return fastTransfer(sftp, "put", src, dst, concurrency, onProgress);
}
function fastGet(sftp, src, dst, concurrency, onProgress) {
	return fastTransfer(sftp, "get", src, dst, concurrency, onProgress);
}
//#endregion
//#region src/engine/tunnel.ts
function destroyQuietly(target) {
	try {
		target.destroy();
	} catch {}
}
/**
* Idempotently retire a tunnel after its SSH link dies. Registry membership
* guards late callbacks, and no teardown error may escape a net connection
* handler because that would terminate the Host process.
*/
function abortTunnel(engine, id) {
	try {
		stopTunnel(engine, id);
	} catch {}
}
/** Start a local port-forward tunnel bound to 127.0.0.1. */
async function startTunnel(engine, alias, options) {
	if (!Number.isInteger(options.remotePort) || options.remotePort < 1 || options.remotePort > 65535) throw new Error("remotePort must be an integer in 1..65535");
	if (options.localPort !== void 0 && (!Number.isInteger(options.localPort) || options.localPort < 1 || options.localPort > 65535)) throw new Error("localPort must be an integer in 1..65535");
	if (engine.store.find(alias) === void 0) throw new Error("alias '" + alias + "' not found — add it first");
	const remoteHost = options.remoteHost ?? "127.0.0.1";
	const id = "tun-" + engine.nextTunnelId;
	engine.nextTunnelId += 1;
	const info = {
		id,
		alias,
		localPort: 0,
		remoteHost,
		remotePort: options.remotePort,
		state: "connecting",
		startedAt: Date.now()
	};
	const existing = engine.pool.get(alias);
	if (existing !== void 0 && existing.broken) disposeRecord(engine, alias, existing);
	const record = engine.pool.get(alias) ?? await acquire(engine, alias);
	const client = record.client;
	const sockets = /* @__PURE__ */ new Set();
	const onLinkClosed = () => {
		abortTunnel(engine, id);
	};
	const detachLink = () => {
		client.off("close", onLinkClosed);
	};
	const server = createServer((socket) => {
		socket.on("error", () => {
			destroyQuietly(socket);
		});
		sockets.add(socket);
		socket.on("close", () => {
			sockets.delete(socket);
		});
		if (record.broken) {
			destroyQuietly(socket);
			abortTunnel(engine, id);
			return;
		}
		try {
			client.forwardOut("127.0.0.1", 0, remoteHost, options.remotePort, (error, stream) => {
				if (error !== void 0) {
					destroyQuietly(socket);
					return;
				}
				if (socket.destroyed) {
					try {
						stream.close();
					} catch {}
					destroyQuietly(stream);
					return;
				}
				const destroy = () => {
					destroyQuietly(socket);
					try {
						stream.close();
					} catch {}
				};
				stream.on("error", destroy);
				stream.on("close", destroy);
				socket.on("close", destroy);
				stream.pipe(socket).pipe(stream);
			});
		} catch {
			destroyQuietly(socket);
			abortTunnel(engine, id);
		}
	});
	record.inFlight += 1;
	try {
		await new Promise((resolve, reject) => {
			server.once("error", reject);
			server.listen(options.localPort ?? 0, "127.0.0.1", () => {
				server.removeListener("error", reject);
				resolve();
			});
		});
	} catch (error) {
		record.inFlight -= 1;
		if (!record.pinned && record.inFlight === 0) disposeRecord(engine, alias, record);
		throw error;
	}
	record.pinned = true;
	record.inFlight -= 1;
	server.on("error", () => {
		abortTunnel(engine, id);
	});
	const address = server.address();
	info.localPort = typeof address === "object" && address !== null ? address.port : 0;
	info.state = "forwarding";
	engine.tunnels.set(id, {
		info,
		server,
		alias,
		record,
		sockets,
		detachLink
	});
	client.once("close", onLinkClosed);
	if (record.broken) {
		info.state = "failed";
		info.error = "ssh link closed while the tunnel was starting";
		abortTunnel(engine, id);
	}
	return info;
}
function listTunnels(engine) {
	return [...engine.tunnels.values()].map((tunnel) => ({ ...tunnel.info }));
}
function stopTunnel(engine, id) {
	const tunnel = engine.tunnels.get(id);
	if (tunnel === void 0) return false;
	engine.tunnels.delete(id);
	try {
		tunnel.detachLink?.();
	} catch {}
	try {
		tunnel.server.close();
	} catch {}
	for (const socket of tunnel.sockets) destroyQuietly(socket);
	tunnel.sockets.clear();
	if (![...engine.tunnels.values()].some((candidate) => candidate.record === tunnel.record)) if (engine.pool.get(tunnel.alias) === tunnel.record) if (!tunnel.record.broken && tunnel.record.inFlight > 0) {
		tunnel.record.pinned = false;
		tunnel.record.idleAt = Date.now();
	} else disposeRecord(engine, tunnel.alias, tunnel.record);
	else endRecordChain(tunnel.record);
	return true;
}
function stopAllTunnels(engine, alias) {
	let count = 0;
	for (const [id, tunnel] of [...engine.tunnels]) if (alias === void 0 || tunnel.alias === alias) {
		stopTunnel(engine, id);
		count += 1;
	}
	return count;
}
//#endregion
//#region src/engine/cluster.ts
function normalizeStringList(values) {
	if (!Array.isArray(values)) return void 0;
	return values.filter((value) => typeof value === "string").map((value) => value.trim()).filter((value) => value !== "");
}
function hasClusterSelector(options) {
	const aliases = normalizeStringList(options.aliases);
	if (aliases !== void 0 && aliases.length > 0) return true;
	if (typeof options.environment === "string" && options.environment.trim() !== "") return true;
	const tags = normalizeStringList(options.tags);
	return tags !== void 0 && tags.length > 0;
}
async function cluster(engine, options) {
	const aliases = normalizeStringList(options.aliases);
	const environment = typeof options.environment === "string" && options.environment.trim() !== "" ? options.environment.trim() : void 0;
	const tags = normalizeStringList(options.tags);
	if (!hasClusterSelector({
		aliases,
		environment,
		tags
	})) throw new Error("ssh_cluster requires aliases, environment, or tags to limit the target set");
	let targets = engine.store.listSummaries();
	if (aliases !== void 0 && aliases.length > 0) targets = targets.filter((entry) => aliases.includes(entry.alias));
	if (environment !== void 0) targets = targets.filter((entry) => entry.environment === environment);
	if (tags !== void 0 && tags.length > 0) targets = targets.filter((entry) => tags.every((tag) => entry.tags.includes(tag)));
	if (targets.length === 0) return [];
	if (options.maxWorkers !== void 0 && (!Number.isInteger(options.maxWorkers) || options.maxWorkers < 1)) throw new Error("maxWorkers must be a positive integer");
	const workers = Math.min(engine.opts.defaultMaxWorkers, options.maxWorkers ?? engine.opts.defaultMaxWorkers, targets.length);
	const results = [];
	const queue = [...targets];
	const run = async () => {
		while (queue.length > 0) {
			const entry = queue.shift();
			try {
				const result = await execCommand(engine, entry.alias, options.command, options.timeoutMs, options.signal);
				results.push({
					alias: entry.alias,
					ok: result.success,
					exitCode: result.exitCode,
					timedOut: result.timedOut,
					stdout: result.stdout,
					stderr: result.stderr,
					durationMs: result.durationMs,
					...result.error !== void 0 ? { error: result.error } : {}
				});
			} catch (error) {
				results.push({
					alias: entry.alias,
					ok: false,
					error: error instanceof Error ? error.message : String(error)
				});
			}
		}
	};
	await Promise.all(Array.from({ length: workers }, () => run()));
	return results;
}
//#endregion
//#region src/engine.ts
var SshEngine = class {
	store;
	opts;
	pool = /* @__PURE__ */ new Map();
	acquireQueue = /* @__PURE__ */ new Map();
	tunnels = /* @__PURE__ */ new Map();
	nextTunnelId = 1;
	sweepTimer;
	constructor(store, options) {
		this.store = store;
		this.opts = {
			...DEFAULTS,
			...options
		};
		this.sweepTimer = setInterval(() => sweepPool(this), Math.max(1e4, this.opts.idleTimeoutMs / 4));
		this.sweepTimer.unref?.();
	}
	/** Apply the pre-ready ceiling to future connects; pooled connections keep serving until they reconnect. */
	setConnectTimeout(timeoutMs) {
		this.opts.connectTimeoutMs = timeoutMs;
	}
	/** Secret-free host list, optionally filtered by query. */
	list(query) {
		return this.store.listSummaries(query);
	}
	find(alias) {
		return this.store.findSummary(alias);
	}
	async exec(alias, command, timeoutMs, signal) {
		return execCommand(this, alias, command, timeoutMs, signal);
	}
	async cluster(options) {
		return cluster(this, options);
	}
	/** Open a PTY shell on a standalone connection outside the pool. */
	async openShell(alias, size, onKeyboardInteractive) {
		return openShell(this, alias, size, onKeyboardInteractive);
	}
	async upload(alias, localPath, remotePath, recursive, onProgress) {
		return upload(this, alias, localPath, remotePath, recursive, onProgress);
	}
	async download(alias, remotePath, localPath, onProgress, maxBytes) {
		return download(this, alias, remotePath, localPath, onProgress, maxBytes);
	}
	async ls(alias, path) {
		return ls(this, alias, path);
	}
	/** Start a local port-forward tunnel bound to 127.0.0.1. */
	async startTunnel(alias, options) {
		return startTunnel(this, alias, options);
	}
	listTunnels() {
		return listTunnels(this);
	}
	stopTunnel(id) {
		return stopTunnel(this, id);
	}
	stopAllTunnels(alias) {
		return stopAllTunnels(this, alias);
	}
	/** Stop tunnels and close the pooled connection so deleted or changed hosts cannot keep stale authentication. */
	dropAlias(alias) {
		invalidateAlias(this, alias);
		stopAllTunnels(this, alias);
		disposeRecord(this, alias);
	}
	async test(alias) {
		const started = Date.now();
		try {
			const result = await this.exec(alias, "echo ok", 1e4);
			return result.success ? {
				ok: true,
				latencyMs: result.durationMs
			} : {
				ok: false,
				latencyMs: result.durationMs,
				error: "remote exit code " + result.exitCode
			};
		} catch (error) {
			return {
				ok: false,
				latencyMs: Date.now() - started,
				error: error instanceof Error ? error.message : String(error)
			};
		}
	}
	dispose() {
		markPoolDisposed(this);
		if (this.sweepTimer !== void 0) clearInterval(this.sweepTimer);
		for (const id of [...this.tunnels.keys()]) stopTunnel(this, id);
		for (const alias of [...this.pool.keys()]) disposeRecord(this, alias);
	}
};
//#endregion
//#region src/engine/terminal-sessions.ts
/**
* The Host owns PTY sessions across view detach and reattach. Reap detached
* sessions after an idle window and retain exited ones briefly so a returning
* view can replay the final screen.
*/
/** Pause the shell above this attached-socket buffer size. */
const BACKPRESSURE_HIGH_WATER = 1024 * 1024;
/** Resume only after every attached socket drains below this size. */
const BACKPRESSURE_LOW_WATER = 512 * 1024;
const DEFAULT_MAX_BUFFER_BYTES = 256 * 1024;
const DEFAULT_IDLE_MS = 600 * 1e3;
const DEFAULT_EXIT_GRACE_MS = 60 * 1e3;
function clampDimension(value, min, fallback) {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.max(min, Math.trunc(value));
}
var TerminalSessionRegistry = class {
	sessions = /* @__PURE__ */ new Map();
	deps;
	maxBufferBytes;
	idleMs;
	exitGraceMs;
	constructor(deps) {
		this.deps = deps;
		this.maxBufferBytes = deps.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
		this.idleMs = deps.idleMs ?? DEFAULT_IDLE_MS;
		this.exitGraceMs = deps.exitGraceMs ?? DEFAULT_EXIT_GRACE_MS;
	}
	async open(ws, alias, size) {
		const session = {
			id: randomBytes(9).toString("hex"),
			alias,
			sockets: /* @__PURE__ */ new Set(),
			decoder: new StringDecoder("utf8"),
			buffer: [],
			bufferChunkBytes: [],
			bufferHead: 0,
			bufferBytes: 0,
			paused: false,
			exited: false
		};
		session.onDrain = () => {
			if (session.paused) this.applyBackpressure(session);
		};
		this.sessions.set(session.id, session);
		this.bind(ws, session);
		try {
			const shell = await this.deps.openShell(alias, size, this.keyboardInteractive(session));
			if (!this.sessions.has(session.id)) {
				shell.close();
				return;
			}
			session.shell = shell;
			shell.onData = (data) => {
				const text = session.decoder.write(data);
				if (text !== "") this.pushOutput(session, text);
			};
			shell.onExit = (code, error) => {
				this.finish(session, code, error);
			};
			this.send(session, {
				type: "ready",
				alias,
				sessionId: session.id
			});
		} catch (error) {
			this.send(session, {
				type: "exit",
				code: null,
				error: error instanceof Error ? error.message : String(error)
			});
			this.end(session);
		}
	}
	/** Attach and replay scrollback; return false for an expired or reaped session. */
	attach(ws, sessionId, size) {
		const session = this.sessions.get(sessionId);
		if (session === void 0) return false;
		this.bind(ws, session);
		this.clearReap(session);
		for (let index = session.bufferHead; index < session.buffer.length; index += 1) this.sendPayload(session, ws, JSON.stringify({
			type: "output",
			data: session.buffer[index]
		}));
		this.sendPayload(session, ws, JSON.stringify({
			type: "ready",
			alias: session.alias,
			sessionId: session.id
		}));
		if (session.exited) {
			this.sendPayload(session, ws, JSON.stringify({
				type: "exit",
				code: session.exit?.code ?? null,
				error: session.exit?.error
			}));
			this.scheduleReap(session, this.exitGraceMs);
		} else {
			session.shell?.resize(clampDimension(size.cols, 2, 80), clampDimension(size.rows, 1, 24));
			this.applyBackpressure(session);
		}
		return true;
	}
	dispose() {
		for (const session of [...this.sessions.values()]) this.end(session);
		this.sessions.clear();
	}
	size() {
		return this.sessions.size;
	}
	bind(ws, session) {
		session.sockets.add(ws);
		ws.on("message", (data) => {
			let frame;
			try {
				frame = JSON.parse(String(data));
			} catch {
				return;
			}
			if (typeof frame !== "object" || frame === null) return;
			if (frame.type === "input") {
				if (typeof frame.data === "string") session.shell?.send(frame.data);
			} else if (frame.type === "resize") session.shell?.resize(clampDimension(frame.cols, 2, 80), clampDimension(frame.rows, 1, 24));
			else if (frame.type === "auth_response") {
				const finish = session.pendingAuthFinish;
				session.pendingAuthFinish = void 0;
				const responses = Array.isArray(frame.responses) ? frame.responses.filter((item) => typeof item === "string") : [];
				try {
					finish?.(responses);
				} catch {}
			} else if (frame.type === "close") this.end(session);
			else if (frame.type === "detach") this.detach(ws);
		});
		ws.on("close", () => {
			this.detach(ws);
		});
		ws.on("error", () => {
			this.detach(ws);
		});
	}
	/** Remove one socket while keeping the Host shell alive. */
	detach(ws) {
		for (const session of this.sessions.values()) {
			if (!session.sockets.delete(ws)) continue;
			if (session.sockets.size === 0) this.scheduleReap(session, session.exited ? this.exitGraceMs : this.idleMs);
			if (session.paused) this.applyBackpressure(session);
			return;
		}
	}
	end(session) {
		this.clearReap(session);
		this.sessions.delete(session.id);
		if (session.pendingAuthFinish !== void 0) {
			const finish = session.pendingAuthFinish;
			session.pendingAuthFinish = void 0;
			try {
				finish([]);
			} catch {}
		}
		for (const ws of [...session.sockets]) {
			session.sockets.delete(ws);
			try {
				ws.close(1e3);
			} catch {}
		}
		try {
			session.shell?.close();
		} catch {}
	}
	/** Mark the session exited and retain it briefly for reattach. */
	finish(session, code, error) {
		if (session.exited) return;
		const tail = session.decoder.end();
		if (tail !== "") this.pushOutput(session, tail);
		session.exited = true;
		session.exit = {
			code,
			error
		};
		this.send(session, {
			type: "exit",
			code,
			error
		});
		for (const ws of [...session.sockets]) {
			session.sockets.delete(ws);
			try {
				ws.close(1e3);
			} catch {}
		}
		this.scheduleReap(session, this.exitGraceMs);
	}
	/** Keep at most maxBytes from the tail without splitting UTF-8 characters. */
	trimTailToUtf8Bytes(data, maxBytes) {
		if (maxBytes <= 0) return {
			text: "",
			bytes: 0
		};
		const buf = Buffer.from(data, "utf8");
		if (buf.byteLength <= maxBytes) return {
			text: data,
			bytes: buf.byteLength
		};
		let start = buf.byteLength - maxBytes;
		while (start < buf.byteLength && (buf[start] & 192) === 128) start += 1;
		const tail = buf.subarray(start);
		return {
			text: tail.toString("utf8"),
			bytes: tail.byteLength
		};
	}
	/** Append to the constant-time replay ring while enforcing the byte cap. */
	pushOutput(session, data) {
		const chunkBytes = Buffer.byteLength(data, "utf8");
		if (chunkBytes > this.maxBufferBytes) {
			const trimmed = this.trimTailToUtf8Bytes(data, this.maxBufferBytes);
			session.buffer = trimmed.text === "" ? [] : [trimmed.text];
			session.bufferChunkBytes = trimmed.text === "" ? [] : [trimmed.bytes];
			session.bufferHead = 0;
			session.bufferBytes = trimmed.bytes;
		} else {
			session.buffer.push(data);
			session.bufferChunkBytes.push(chunkBytes);
			session.bufferBytes += chunkBytes;
			while (session.bufferBytes > this.maxBufferBytes && session.buffer.length - session.bufferHead > 1) {
				session.bufferBytes -= session.bufferChunkBytes[session.bufferHead];
				session.bufferHead += 1;
			}
			if (session.bufferHead >= 64 && session.bufferHead * 2 >= session.buffer.length) {
				session.buffer = session.buffer.slice(session.bufferHead);
				session.bufferChunkBytes = session.bufferChunkBytes.slice(session.bufferHead);
				session.bufferHead = 0;
			}
		}
		this.send(session, {
			type: "output",
			data
		});
	}
	send(session, frame) {
		const payload = JSON.stringify(frame);
		for (const ws of session.sockets) this.sendPayload(session, ws, payload);
		this.applyBackpressure(session);
	}
	sendPayload(session, ws, payload) {
		if (ws.readyState !== WebSocket.OPEN) return;
		try {
			if ((session.paused || ws.bufferedAmount + payload.length > BACKPRESSURE_LOW_WATER) && session.onDrain !== void 0) ws.send(payload, session.onDrain);
			else ws.send(payload);
		} catch {}
	}
	applyBackpressure(session) {
		const shell = session.shell;
		if (shell === void 0 || session.exited) return;
		let high = false;
		let low = true;
		for (const ws of session.sockets) {
			if (ws.bufferedAmount > BACKPRESSURE_HIGH_WATER) high = true;
			if (ws.bufferedAmount > BACKPRESSURE_LOW_WATER) low = false;
		}
		if (high && !session.paused) {
			session.paused = true;
			shell.pause();
		} else if (low && session.paused) {
			session.paused = false;
			shell.resume();
		}
	}
	/** Route a keyboard-interactive challenge through an attached socket. */
	keyboardInteractive(session) {
		return (name, instructions, _lang, prompts, finish) => {
			session.pendingAuthFinish = finish;
			this.send(session, {
				type: "auth_prompt",
				name,
				instructions,
				prompts: prompts.map((p) => ({
					prompt: p.prompt,
					echo: p.echo
				}))
			});
		};
	}
	scheduleReap(session, delayMs) {
		this.clearReap(session);
		const timer = setTimeout(() => {
			session.reapTimer = void 0;
			if (session.sockets.size > 0) return;
			this.end(session);
		}, delayMs);
		timer.unref?.();
		session.reapTimer = timer;
	}
	clearReap(session) {
		if (session.reapTimer !== void 0) {
			clearTimeout(session.reapTimer);
			session.reapTimer = void 0;
		}
	}
};
//#endregion
//#region src/http.ts
const DEFAULT_JSON_BODY_MAX_BYTES = 64 * 1024;
const JSON_HEADERS = {
	"content-type": "application/json; charset=utf-8",
	"referrer-policy": "no-referrer"
};
/**
* Returns null for empty, invalid, oversized, or (with objectOnly) non-object bodies.
* Overflow abandons the request without draining it; callers must not read it again.
*/
async function readJsonBody(req, opts = {}) {
	const maxBytes = opts.maxBytes ?? DEFAULT_JSON_BODY_MAX_BYTES;
	const chunks = [];
	let size = 0;
	for await (const chunk of req) {
		const buffer = chunk;
		size += buffer.length;
		if (size > maxBytes) {
			req.destroy();
			return null;
		}
		chunks.push(buffer);
	}
	const text = Buffer.concat(chunks).toString("utf8");
	if (text === "") return null;
	try {
		const parsed = JSON.parse(text);
		if (opts.objectOnly && !isJsonObject(parsed)) return null;
		return parsed;
	} catch {
		return null;
	}
}
function isJsonObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
/** Writes JSON with the shared headers; caller headers may append or override them. */
function writeJson(res, status, body, headers = {}) {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		...JSON_HEADERS,
		...headers
	});
	res.end(payload);
}
//#endregion
//#region src/loopback.ts
function isIPv4Loopback(v4) {
	const parts = v4.split(".");
	return parts.length === 4 && parts[0] === "127" && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}
function isLoopbackAddress(address) {
	if (address === void 0) return false;
	const normalized = address.toLowerCase();
	if (normalized === "::1") return true;
	if (normalized.startsWith("::ffff:")) return isIPv4Loopback(normalized.slice(7));
	return isIPv4Loopback(normalized);
}
function isLoopbackHostname(hostname) {
	if (hostname === "localhost" || hostname === "[::1]") return true;
	return isIPv4Loopback(hostname);
}
function isProxiedRequest(request) {
	return request.headers["cf-connecting-ip"] !== void 0 || request.headers["x-forwarded-for"] !== void 0 || request.headers["forwarded"] !== void 0 || request.headers["x-real-ip"] !== void 0 || request.headers["true-client-ip"] !== void 0;
}
function parseHostHeader(host) {
	if (typeof host !== "string" || host.length === 0) return void 0;
	if (/[\s@/\\?#]/.test(host)) return void 0;
	try {
		return new URL("http://" + host);
	} catch {
		return;
	}
}
/**
* Refuses forwarded requests because a proxy makes the socket and Host describe the proxy, not the client.
*/
function isLoopbackRequest(request) {
	if (!isLoopbackAddress(request.socket.remoteAddress)) return false;
	if (isProxiedRequest(request)) return false;
	const hostUrl = parseHostHeader(request.headers.host);
	if (hostUrl === void 0) return false;
	if (!isLoopbackHostname(hostUrl.hostname)) return false;
	if (request.headers["sec-fetch-site"] === "cross-site") return false;
	const origin = request.headers.origin;
	if (origin === void 0) return true;
	try {
		return new URL(origin).host === hostUrl.host;
	} catch {
		return false;
	}
}
//#endregion
//#region src/connection-trust.ts
function resolveConnection(ctx) {
	try {
		const candidate = typeof ctx.get === "function" ? ctx.get("connection", false) ?? ctx.get("connection") : ctx.connection;
		return candidate !== void 0 && candidate !== null && typeof candidate.admit === "function" ? candidate : void 0;
	} catch {
		return;
	}
}
function connectionAdmits(connection, request) {
	if (connection === void 0 || typeof connection.admit !== "function") return false;
	try {
		const admission = connection.admit(request);
		return admission.rejection === void 0 && "peer" in admission && admission.peer !== void 0;
	} catch {
		return false;
	}
}
/**
* Captures connection in a scope that injects connection.authentication, because admit(request) resolves it through the calling fiber.
* Falls back to an optional bare lookup when that service is absent.
*/
function captureConnection(ctx, effectName) {
	let captured;
	const inject = ctx.inject;
	if (typeof inject === "function") inject.call(ctx, ["connection", "connection.authentication"], (scoped) => {
		scoped.effect(() => {
			captured = resolveConnection(scoped);
			return () => {
				captured = void 0;
			};
		}, effectName);
	});
	return () => captured ?? resolveConnection(ctx);
}
//#endregion
//#region src/protocol.ts
const SSH_API = {
	hosts: "/api/dsh-ssh/hosts",
	keys: "/api/dsh-ssh/keys",
	importSshConfig: "/api/dsh-ssh/hosts/import-ssh-config",
	test: "/api/dsh-ssh/test",
	exec: "/api/dsh-ssh/exec",
	cluster: "/api/dsh-ssh/cluster",
	upload: "/api/dsh-ssh/upload",
	download: "/api/dsh-ssh/download",
	ls: "/api/dsh-ssh/ls",
	tunnel: "/api/dsh-ssh/tunnel",
	terminal: "/api/dsh-ssh/terminal"
};
//#endregion
//#region src/routes.ts
/**
* Every route executes remote operations and must pass Host connection trust
* or the strict loopback and same-origin fence.
*/
/** Upload and download bodies are staged to disk around SFTP transfers. */
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = MAX_UPLOAD_BYTES;
/** The webserver hands over a raw upgraded socket, so terminal upgrades require real RFC 6455 framing. */
const terminalWss = new WebSocketServer({ noServer: true });
function queryParam(url, name) {
	const value = url.searchParams.get(name);
	return value === null ? void 0 : value;
}
function safeAttachmentFilename(raw) {
	let clean = "";
	for (let i = 0; i < raw.length; i += 1) {
		const code = raw.charCodeAt(i);
		if (code < 32 || code === 127 || code === 34 || code === 92) continue;
		clean += raw[i];
	}
	return clean === "" ? "download" : clean;
}
function makeRoutes(deps) {
	const { store, engine } = deps;
	const staging = deps.stagingDir ?? join(tmpdir(), "dsh-ssh-uploads");
	const maxUploadBytes = deps.maxUploadBytes ?? MAX_UPLOAD_BYTES;
	const maxDownloadBytes = deps.maxDownloadBytes ?? MAX_DOWNLOAD_BYTES;
	mkdirSync(staging, {
		recursive: true,
		mode: 448
	});
	const allowed = (req) => connectionAdmits(deps.connection?.(), req) || isLoopbackRequest(req);
	/** Require Host connection trust or the loopback fence, then the expected method. */
	const guard = (req, res, method) => {
		if (!allowed(req)) {
			writeJson(res, 403, { error: "forbidden: loopback-only" });
			return false;
		}
		if (req.method !== method) {
			writeJson(res, 405, { error: `method not allowed: ${req.method}` });
			return false;
		}
		return true;
	};
	const routes = [
		{
			kind: "exact",
			path: SSH_API.hosts,
			handler: async (req, res) => {
				const method = req.method ?? "GET";
				if (!allowed(req)) {
					writeJson(res, 403, { error: "forbidden: loopback-only" });
					return;
				}
				const url = new URL(req.url ?? "/", "http://localhost");
				if (method === "GET") {
					try {
						writeJson(res, 200, { hosts: store.listPanelSummaries(queryParam(url, "query")) });
					} catch (error) {
						writeJson(res, 503, { error: error instanceof Error ? error.message : String(error) });
					}
					return;
				}
				if (method === "POST") {
					const body = await readJsonBody(req);
					if (body === null) {
						writeJson(res, 400, { error: "invalid JSON body" });
						return;
					}
					try {
						const entry = store.create(store.resolveManagedKey(body));
						writeJson(res, 201, { host: store.summarizePanel(entry) });
					} catch (error) {
						writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
					}
					return;
				}
				if (method !== "PATCH" && method !== "DELETE") {
					writeJson(res, 405, { error: `method not allowed: ${method}` });
					return;
				}
				const alias = queryParam(url, "alias");
				if (alias === void 0 || alias === "") {
					writeJson(res, 400, { error: "alias query parameter is required" });
					return;
				}
				if (method === "PATCH") {
					const body = await readJsonBody(req);
					if (body === null) {
						writeJson(res, 400, { error: "invalid JSON body" });
						return;
					}
					try {
						const resolved = store.resolveManagedKey(body);
						const entry = store.update(alias, resolved);
						const patch = resolved;
						if ([
							"host",
							"port",
							"user",
							"auth",
							"proxyJump",
							"proxyCommand",
							"forwardAgent"
						].some((key) => patch[key] !== void 0)) engine.dropAlias(alias);
						writeJson(res, 200, { host: store.summarizePanel(entry) });
					} catch (error) {
						writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
					}
					return;
				}
				if (method === "DELETE") {
					try {
						engine.dropAlias(alias);
						store.delete(alias);
						writeJson(res, 200, { ok: true });
					} catch (error) {
						writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
					}
					return;
				}
				writeJson(res, 405, { error: `method not allowed: ${method}` });
			}
		},
		{
			kind: "exact",
			path: SSH_API.keys,
			handler: async (req, res) => {
				const method = req.method ?? "GET";
				if (!allowed(req)) {
					writeJson(res, 403, { error: "forbidden: loopback-only" });
					return;
				}
				if (method === "GET") {
					try {
						writeJson(res, 200, { keys: store.listKeys() });
					} catch (error) {
						writeJson(res, 503, { error: error instanceof Error ? error.message : String(error) });
					}
					return;
				}
				const url = new URL(req.url ?? "/", "http://localhost");
				if (method === "POST") {
					const body = await readJsonBody(req);
					if (body === null) {
						writeJson(res, 400, { error: "invalid JSON body" });
						return;
					}
					try {
						writeJson(res, 201, { key: store.createKey(body) });
					} catch (error) {
						writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
					}
					return;
				}
				if (method !== "PATCH" && method !== "DELETE") {
					writeJson(res, 405, { error: `method not allowed: ${method}` });
					return;
				}
				const id = queryParam(url, "id");
				if (id === void 0 || id === "") {
					writeJson(res, 400, { error: "id query parameter is required" });
					return;
				}
				if (method === "DELETE") {
					try {
						store.deleteKey(id);
						writeJson(res, 200, { ok: true });
					} catch (error) {
						writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
					}
					return;
				}
				const body = await readJsonBody(req);
				if (body === null) {
					writeJson(res, 400, { error: "invalid JSON body" });
					return;
				}
				try {
					writeJson(res, 200, { key: store.updateKey(id, body) });
				} catch (error) {
					writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
				}
			}
		},
		{
			kind: "exact",
			path: SSH_API.importSshConfig,
			handler: async (req, res) => {
				if (!guard(req, res, "POST")) return;
				try {
					writeJson(res, 200, { result: store.importFromSshConfig() });
				} catch (error) {
					writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
				}
			}
		},
		{
			kind: "exact",
			path: SSH_API.test,
			handler: async (req, res) => {
				if (!guard(req, res, "POST")) return;
				const body = await readJsonBody(req);
				const alias = typeof body?.alias === "string" ? body.alias : "";
				if (alias === "") {
					writeJson(res, 400, { error: "alias is required" });
					return;
				}
				try {
					writeJson(res, 200, { result: await engine.test(alias) });
				} catch (error) {
					writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
				}
			}
		},
		{
			kind: "exact",
			path: SSH_API.exec,
			handler: async (req, res) => {
				if (!guard(req, res, "POST")) return;
				const body = await readJsonBody(req);
				const alias = typeof body?.alias === "string" ? body.alias : "";
				const command = typeof body?.command === "string" ? body.command : "";
				if (alias === "" || command === "") {
					writeJson(res, 400, { error: "alias and command are required" });
					return;
				}
				const timeoutMs = typeof body?.timeoutMs === "number" ? body.timeoutMs : void 0;
				try {
					writeJson(res, 200, { result: await engine.exec(alias, command, timeoutMs) });
				} catch (error) {
					writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
				}
			}
		},
		{
			kind: "exact",
			path: SSH_API.cluster,
			handler: async (req, res) => {
				if (!guard(req, res, "POST")) return;
				const body = await readJsonBody(req);
				const command = typeof body?.command === "string" ? body.command : "";
				if (command === "") {
					writeJson(res, 400, { error: "command is required" });
					return;
				}
				const aliases = Array.isArray(body?.aliases) ? body.aliases.filter((x) => typeof x === "string") : void 0;
				const tags = Array.isArray(body?.tags) ? body.tags.filter((x) => typeof x === "string") : void 0;
				const environment = typeof body?.environment === "string" ? body.environment : void 0;
				const timeoutMs = typeof body?.timeoutMs === "number" ? body.timeoutMs : void 0;
				const maxWorkers = typeof body?.maxWorkers === "number" ? body.maxWorkers : void 0;
				if (!hasClusterSelector({
					aliases,
					environment,
					tags
				})) {
					writeJson(res, 400, { error: "ssh_cluster requires aliases, environment, or tags to limit the target set" });
					return;
				}
				try {
					writeJson(res, 200, { results: await engine.cluster({
						command,
						aliases,
						environment,
						tags,
						timeoutMs,
						maxWorkers
					}) });
				} catch (error) {
					writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
				}
			}
		},
		{
			kind: "exact",
			path: SSH_API.ls,
			handler: async (req, res) => {
				if (!guard(req, res, "GET")) return;
				const url = new URL(req.url ?? "/", "http://localhost");
				const alias = queryParam(url, "alias");
				const path = queryParam(url, "path") ?? "/";
				if (alias === void 0 || alias === "") {
					writeJson(res, 400, { error: "alias query parameter is required" });
					return;
				}
				try {
					writeJson(res, 200, { entries: await engine.ls(alias, path) });
				} catch (error) {
					writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
				}
			}
		},
		{
			kind: "exact",
			path: SSH_API.tunnel,
			handler: async (req, res) => {
				if (!guard(req, res, "POST")) return;
				const body = await readJsonBody(req);
				const action = typeof body?.action === "string" ? body.action : "";
				if (action === "list") {
					writeJson(res, 200, { tunnels: engine.listTunnels() });
					return;
				}
				if (action === "start") {
					const alias = typeof body?.alias === "string" ? body.alias : "";
					const remotePort = typeof body?.remotePort === "number" ? body.remotePort : void 0;
					if (alias === "" || remotePort === void 0) {
						writeJson(res, 400, { error: "alias and remotePort are required" });
						return;
					}
					try {
						writeJson(res, 200, { tunnel: await engine.startTunnel(alias, {
							remotePort,
							remoteHost: typeof body?.remoteHost === "string" && body.remoteHost !== "" ? body.remoteHost : void 0,
							localPort: typeof body?.localPort === "number" ? body.localPort : void 0
						}) });
					} catch (error) {
						writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
					}
					return;
				}
				if (action === "stop") {
					const id = typeof body?.tunnelId === "string" ? body.tunnelId : "";
					if (id === "") {
						writeJson(res, 400, { error: "tunnelId is required" });
						return;
					}
					writeJson(res, 200, { ok: engine.stopTunnel(id) });
					return;
				}
				if (action === "stop-all") {
					const alias = typeof body?.alias === "string" ? body.alias : void 0;
					writeJson(res, 200, { stopped: engine.stopAllTunnels(alias === "" ? void 0 : alias) });
					return;
				}
				writeJson(res, 400, { error: `unknown action '${action}'` });
			}
		},
		{
			kind: "exact",
			path: SSH_API.upload,
			handler: async (req, res) => {
				if (!guard(req, res, "POST")) return;
				const url = new URL(req.url ?? "/", "http://localhost");
				const alias = queryParam(url, "alias");
				const remotePath = queryParam(url, "remotePath");
				if (alias === void 0 || remotePath === void 0) {
					writeJson(res, 400, { error: "alias and remotePath query parameters are required" });
					return;
				}
				const declared = Number(req.headers["content-length"]);
				if (Number.isFinite(declared) && declared > maxUploadBytes) {
					writeJson(res, 413, { error: "upload body too large" });
					return;
				}
				res.writeHead(200, {
					"content-type": "application/x-ndjson; charset=utf-8",
					"cache-control": "no-cache",
					"referrer-policy": "no-referrer"
				});
				const emit = (line) => {
					try {
						res.write(JSON.stringify(line) + "\n");
					} catch {}
				};
				mkdirSync(staging, {
					recursive: true,
					mode: 448
				});
				const tmp = join(staging, `upload-${randomBytes(6).toString("hex")}`);
				const sink = createWriteStream(tmp, { mode: 384 });
				let settled = false;
				const cleanup = () => {
					unlink(tmp).catch(() => void 0).finally(() => {
						try {
							res.end();
						} catch {}
					});
				};
				const fail = (error) => {
					if (settled) return;
					settled = true;
					emit({
						type: "result",
						ok: false,
						error: error instanceof Error ? error.message : String(error)
					});
					if (sink.destroyed) cleanup();
					else {
						sink.once("close", cleanup);
						try {
							sink.destroy();
						} catch {
							cleanup();
						}
					}
				};
				const done = () => {
					if (settled) return;
					settled = true;
					try {
						res.end();
					} catch {}
				};
				sink.on("error", (error) => fail(error));
				req.on("error", (error) => fail(error));
				req.on("aborted", () => fail("upload aborted by the client"));
				res.on("error", () => fail("response stream closed"));
				res.on("close", () => {
					if (!res.writableEnded) fail("connection closed");
				});
				let received = 0;
				let capped = false;
				req.on("data", (chunk) => {
					received += chunk.byteLength;
					if (received > maxUploadBytes && !capped) {
						capped = true;
						fail("upload body too large");
						res.on("finish", () => {
							try {
								req.destroy();
							} catch {}
						});
						req.resume();
					}
				});
				req.pipe(sink);
				sink.on("finish", async () => {
					if (settled) return;
					emit({
						type: "progress",
						progress: {
							phase: "connecting",
							file: remotePath,
							transferred: 0,
							total: 0,
							percent: 0
						}
					});
					try {
						const outcome = await engine.upload(alias, tmp, remotePath, false, (progress) => emit({
							type: "progress",
							progress
						}));
						emit({
							type: "result",
							ok: true,
							transferredBytes: outcome.bytes
						});
					} catch (error) {
						emit({
							type: "result",
							ok: false,
							error: error instanceof Error ? error.message : String(error)
						});
					} finally {
						await unlink(tmp).catch(() => void 0);
						done();
					}
				});
			}
		},
		{
			kind: "exact",
			path: SSH_API.download,
			handler: async (req, res) => {
				if (!guard(req, res, "GET")) return;
				const url = new URL(req.url ?? "/", "http://localhost");
				const alias = queryParam(url, "alias");
				const remotePath = queryParam(url, "remotePath");
				if (alias === void 0 || remotePath === void 0) {
					writeJson(res, 400, { error: "alias and remotePath query parameters are required" });
					return;
				}
				const tmp = join(staging, `download-${randomBytes(6).toString("hex")}`);
				try {
					mkdirSync(staging, {
						recursive: true,
						mode: 448
					});
					closeSync(openSync(tmp, "wx", 384));
					const outcome = await engine.download(alias, remotePath, tmp, void 0, maxDownloadBytes);
					if (outcome.bytes > maxDownloadBytes) {
						writeJson(res, 413, { error: `download exceeds maximum size (${maxDownloadBytes} bytes)` });
						return;
					}
					if (req.destroyed || res.destroyed) return;
					res.writeHead(200, {
						"content-type": "application/octet-stream",
						"content-length": String(outcome.bytes),
						"content-disposition": `attachment; filename="${safeAttachmentFilename(posix.basename(remotePath))}"`,
						"referrer-policy": "no-referrer"
					});
					await new Promise((resolve, reject) => {
						const source = createReadStream(tmp);
						let settled = false;
						const finish = (err) => {
							if (settled) return;
							settled = true;
							res.off("error", onResError);
							res.off("close", onResClose);
							if (err !== void 0) reject(err);
							else resolve();
						};
						const abortSource = (err) => {
							if (settled) return;
							if (source.closed) {
								finish(err);
								return;
							}
							source.once("close", () => {
								finish(err);
							});
							if (!source.destroyed) try {
								source.destroy();
							} catch {
								finish(err);
							}
						};
						const onResError = (err) => {
							abortSource(err);
						};
						const onResClose = () => {
							if (!res.writableEnded) abortSource();
						};
						source.on("error", (err) => {
							abortSource(err);
						});
						source.on("close", () => {
							finish();
						});
						res.on("error", onResError);
						res.on("close", onResClose);
						source.pipe(res);
					});
				} catch (error) {
					if (!res.headersSent) writeJson(res, error?.code === "ERR_DOWNLOAD_TOO_LARGE" ? 413 : 400, { error: error instanceof Error ? error.message : String(error) });
					else res.destroy();
				} finally {
					await unlink(tmp).catch(() => void 0);
				}
			}
		}
	];
	const terminalSessions = new TerminalSessionRegistry({ openShell: (alias, size, onKeyboardInteractive) => engine.openShell(alias, size, onKeyboardInteractive) });
	const upgrade = {
		path: SSH_API.terminal,
		handler: (req, socket, head) => {
			if (!allowed(req)) {
				socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
				socket.destroy();
				return;
			}
			const url = new URL(req.url ?? "/", "http://localhost");
			const alias = queryParam(url, "alias");
			const sessionId = queryParam(url, "session");
			if (alias === void 0 && sessionId === void 0) {
				socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
				socket.destroy();
				return;
			}
			const cols = Number.parseInt(queryParam(url, "cols") ?? "80", 10);
			const rows = Number.parseInt(queryParam(url, "rows") ?? "24", 10);
			const size = {
				cols: Number.isFinite(cols) ? cols : 80,
				rows: Number.isFinite(rows) ? rows : 24
			};
			terminalWss.handleUpgrade(req, socket, head, (ws) => {
				if (sessionId !== void 0) {
					if (terminalSessions.attach(ws, sessionId, size)) return;
					const expired = {
						type: "exit",
						code: null,
						error: "terminal session expired"
					};
					try {
						ws.send(JSON.stringify(expired));
					} catch {}
					try {
						ws.close(1e3);
					} catch {}
					return;
				}
				terminalSessions.open(ws, alias, size);
			});
		}
	};
	return {
		routes: routes.map((route) => ({
			...route,
			auth: "anonymous"
		})),
		upgrade: {
			...upgrade,
			auth: "anonymous"
		},
		terminalSessions
	};
}
//#endregion
//#region src/service.ts
/**
* Import-free published contract for sibling plugins. Consumers restate this
* shape and resolve it by service name; terminal, tunnel, cluster, listing,
* and streaming capabilities stay outside the face.
* @module @linxin666/dsh-ssh/service
*/
const DSH_SSH_SERVICE = "dshSsh";
//#endregion
//#region src/tools.ts
function text(value) {
	return [{
		type: "text",
		text: value
	}];
}
function toAgentHostRow(host) {
	const { proxyCommand, ...rest } = host;
	return {
		...rest,
		proxyCommandConfigured: proxyCommand !== void 0
	};
}
function renderHosts(hosts) {
	if (hosts.length === 0) return "no hosts configured";
	return [
		"alias | host | port | user | auth | proxy | forward | environment | tags | description",
		"--- | --- | --- | --- | --- | --- | --- | --- | --- | ---",
		...hosts.map((host) => [
			host.alias,
			host.host,
			String(host.port),
			host.user,
			host.auth,
			host.proxyJump.length > 0 ? "jump:" + host.proxyJump.join(",") : host.proxyCommandConfigured ? "proxy-command" : "-",
			host.forwardAgent ? "yes" : "-",
			host.environment ?? "-",
			host.tags.length > 0 ? host.tags.join(",") : "-",
			host.description ?? ""
		].join(" | "))
	].join("\n");
}
/** Render one exec result using the bash-tool exit-code convention. */
function renderExec(result) {
	const parts = [result.timedOut ? "[timed out]" : `[exit code: ${result.exitCode ?? "null"}]`];
	if (result.stdout !== "") parts.push("stdout:\n" + result.stdout);
	if (result.stderr !== "") parts.push("stderr:\n" + result.stderr);
	if (result.error !== void 0) parts.push("error: " + result.error);
	parts.push(`duration: ${result.durationMs} ms`);
	return parts.join("\n");
}
function renderCluster(results) {
	if (results.length === 0) return "no hosts matched";
	return results.map((result) => {
		const status = result.ok ? "ok" : result.timedOut === true ? "timed out" : "failed";
		const tail = result.error !== void 0 ? " (" + result.error + ")" : "";
		return `${result.alias}: ${status} [exit code: ${result.exitCode ?? "null"}]${tail}`;
	}).join("\n");
}
function renderTunnel(tunnel) {
	return `${tunnel.id} ${tunnel.alias} 127.0.0.1:${tunnel.localPort} -> ${tunnel.remoteHost}:${tunnel.remotePort} [${tunnel.state}]`;
}
function sshListTool(engine) {
	return defineTool({
		name: "ssh_list",
		host: "independent",
		description: "List configured SSH hosts (alias, host, user, auth, agent forwarding, environment, tags, description). Use ssh_exec etc. with the alias.",
		parameters: { query: {
			type: "string",
			description: "Optional fuzzy match against alias, description, host, and tags."
		} },
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: { hosts: {
					type: "array",
					required: true,
					items: {
						type: "object",
						additionalProperties: false,
						properties: {
							alias: {
								type: "string",
								required: true
							},
							host: {
								type: "string",
								required: true
							},
							port: {
								type: "integer",
								required: true
							},
							user: {
								type: "string",
								required: true
							},
							auth: {
								type: "string",
								enum: [
									"key",
									"password",
									"agent"
								],
								required: true
							},
							keyReady: {
								type: "boolean",
								required: true
							},
							proxyJump: {
								type: "array",
								items: { type: "string" },
								required: true
							},
							proxyCommandConfigured: {
								type: "boolean",
								required: true
							},
							forwardAgent: {
								type: "boolean",
								required: true
							},
							description: { type: "string" },
							environment: { type: "string" },
							tags: {
								type: "array",
								items: { type: "string" },
								required: true
							},
							location: { type: "string" },
							createdAt: {
								type: "integer",
								required: true
							},
							updatedAt: {
								type: "integer",
								required: true
							}
						}
					}
				} }
			},
			render: (_args, value) => text(renderHosts(value.hosts ?? []))
		},
		isConcurrencySafe: () => true,
		async execute(args) {
			return { hosts: engine.list(args.query).map(toAgentHostRow) };
		}
	});
}
function sshExecTool(engine) {
	return defineTool({
		name: "ssh_exec",
		host: "explicit",
		description: "Execute a shell command on a REMOTE SSH host by alias; the command runs on the remote host, never on this machine. For commands on this machine, use the local bash tool. Prefer combining independent read-only queries into one command.",
		parameters: {
			alias: {
				type: "string",
				required: true,
				description: "Host alias from ssh_list."
			},
			command: {
				type: "string",
				required: true,
				description: "The shell command to run remotely."
			},
			timeoutMs: {
				type: "integer",
				description: "Remote command execution timeout in milliseconds (default 60000); it starts after the connection is ready. The connection and authentication ceiling is the dsh-ssh connectTimeoutMs setting, not this argument."
			}
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					success: {
						type: "boolean",
						required: true
					},
					exitCode: {
						oneOf: [{ type: "integer" }, { type: "null" }],
						required: true
					},
					timedOut: {
						type: "boolean",
						required: true
					},
					stdout: {
						type: "string",
						required: true
					},
					stderr: {
						type: "string",
						required: true
					},
					durationMs: {
						type: "integer",
						required: true
					},
					error: { type: "string" }
				}
			},
			render: (_args, value) => text(renderExec(value))
		},
		async execute(args, exec) {
			try {
				return await engine.exec(args.alias, args.command, args.timeoutMs, exec.signal);
			} catch (error) {
				return {
					success: false,
					exitCode: null,
					timedOut: false,
					stdout: "",
					stderr: "",
					durationMs: 0,
					error: error instanceof Error ? error.message : String(error)
				};
			}
		}
	});
}
function sshUploadTool(engine) {
	return defineTool({
		name: "ssh_upload",
		description: "Transfer a file FROM this machine (the dsh host) TO a remote SSH host. Use this only when the file must be copied to the remote host. Files that stay on this machine are handled with the local file tools (read / write / edit), not ssh_upload.",
		parameters: {
			alias: {
				type: "string",
				required: true,
				description: "Host alias from ssh_list."
			},
			localPath: {
				type: "string",
				required: true,
				description: "Absolute path of the source file on THIS machine (the dsh host) — not a path on the remote host."
			},
			remotePath: {
				type: "string",
				required: true,
				description: "Absolute destination path on the remote SSH host (parent dirs are created)."
			}
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					ok: {
						type: "boolean",
						required: true
					},
					transferredBytes: { type: "integer" },
					files: { type: "integer" },
					error: { type: "string" }
				}
			},
			render: (_args, value) => text(value.ok ? `uploaded ${value.files ?? 1} file(s), ${value.transferredBytes ?? 0} bytes` : `upload failed: ${value.error ?? "unknown error"}`)
		},
		async execute(args) {
			try {
				const outcome = await engine.upload(args.alias, args.localPath, args.remotePath, false);
				return {
					ok: true,
					transferredBytes: outcome.bytes,
					files: outcome.files
				};
			} catch (error) {
				return {
					ok: false,
					error: error instanceof Error ? error.message : String(error)
				};
			}
		}
	});
}
function sshDownloadTool(engine) {
	return defineTool({
		name: "ssh_download",
		description: "Copy a remote FILE from a configured SSH host to this machine (the dsh host). Use this only when the source is on the remote host; files already on this machine are read with the local file tools (read / write / edit), not ssh_download. Directory download is not supported — download files individually.",
		parameters: {
			alias: {
				type: "string",
				required: true,
				description: "Host alias from ssh_list."
			},
			remotePath: {
				type: "string",
				required: true,
				description: "Absolute path of the source file on the remote SSH host."
			},
			localPath: {
				type: "string",
				required: true,
				description: "Absolute destination path on THIS machine (the dsh host)."
			}
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					ok: {
						type: "boolean",
						required: true
					},
					bytes: { type: "integer" },
					error: { type: "string" }
				}
			},
			render: (_args, value) => text(value.ok ? `downloaded ${value.bytes ?? 0} bytes` : `download failed: ${value.error ?? "unknown error"}`)
		},
		async execute(args) {
			try {
				return {
					ok: true,
					bytes: (await engine.download(args.alias, args.remotePath, args.localPath)).bytes
				};
			} catch (error) {
				return {
					ok: false,
					error: error instanceof Error ? error.message : String(error)
				};
			}
		}
	});
}
function sshTunnelTool(engine) {
	return defineTool({
		name: "ssh_tunnel",
		description: "Manage local port-forward tunnels to a configured SSH host. Start a tunnel to reach a remote internal service (database, web UI, API) through 127.0.0.1 on this machine.",
		parameters: {
			action: {
				type: "string",
				required: true,
				enum: [
					"start",
					"list",
					"stop",
					"stop-all"
				],
				description: "start / list / stop / stop-all."
			},
			alias: {
				type: "string",
				description: "Host alias (required for start, optional for stop-all)."
			},
			remotePort: {
				type: "integer",
				description: "Port on the remote side (required for start)."
			},
			remoteHost: {
				type: "string",
				description: "Remote host to forward to (default 127.0.0.1 — the server itself)."
			},
			localPort: {
				type: "integer",
				description: "Local listening port (default: auto-assigned)."
			},
			tunnelId: {
				type: "string",
				description: "Tunnel id (required for stop)."
			}
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					ok: {
						type: "boolean",
						required: true
					},
					tunnel: {
						type: "object",
						additionalProperties: false,
						properties: {
							id: {
								type: "string",
								required: true
							},
							alias: {
								type: "string",
								required: true
							},
							localPort: {
								type: "integer",
								required: true
							},
							remoteHost: {
								type: "string",
								required: true
							},
							remotePort: {
								type: "integer",
								required: true
							},
							state: {
								type: "string",
								enum: [
									"forwarding",
									"connecting",
									"failed"
								],
								required: true
							},
							error: { type: "string" },
							startedAt: {
								type: "integer",
								required: true
							}
						}
					},
					tunnels: {
						type: "array",
						items: {
							type: "object",
							additionalProperties: false,
							properties: {
								id: {
									type: "string",
									required: true
								},
								alias: {
									type: "string",
									required: true
								},
								localPort: {
									type: "integer",
									required: true
								},
								remoteHost: {
									type: "string",
									required: true
								},
								remotePort: {
									type: "integer",
									required: true
								},
								state: {
									type: "string",
									enum: [
										"forwarding",
										"connecting",
										"failed"
									],
									required: true
								},
								error: { type: "string" },
								startedAt: {
									type: "integer",
									required: true
								}
							}
						}
					},
					stopped: { type: "integer" },
					error: { type: "string" }
				}
			},
			render: (_args, value) => {
				if (value.error !== void 0) return text(`tunnel error: ${value.error}`);
				if (value.tunnel !== void 0) {
					if (value.tunnel.state === "failed") return text(`tunnel failed: ${value.tunnel.error ?? "unknown error"}`);
					return text(`tunnel started: ${renderTunnel(value.tunnel)}`);
				}
				if (value.tunnels !== void 0) return text(value.tunnels.length === 0 ? "no active tunnels" : value.tunnels.map(renderTunnel).join("\n"));
				return text(`stopped ${value.stopped ?? 0} tunnel(s)`);
			}
		},
		async execute(args) {
			if (args.action === "list") return {
				ok: true,
				tunnels: engine.listTunnels()
			};
			if (args.action === "start") {
				if (args.alias === void 0 || args.remotePort === void 0) throw new Error("alias and remotePort are required for start");
				try {
					const tunnel = await engine.startTunnel(args.alias, {
						remotePort: args.remotePort,
						remoteHost: args.remoteHost,
						localPort: args.localPort
					});
					return {
						ok: tunnel.state !== "failed",
						tunnel
					};
				} catch (error) {
					return {
						ok: false,
						tunnel: {
							id: "",
							alias: args.alias,
							localPort: 0,
							remoteHost: args.remoteHost ?? "127.0.0.1",
							remotePort: args.remotePort,
							state: "failed",
							error: error instanceof Error ? error.message : String(error),
							startedAt: Date.now()
						}
					};
				}
			}
			if (args.action === "stop") {
				if (args.tunnelId === void 0) throw new Error("tunnelId is required for stop");
				return engine.stopTunnel(args.tunnelId) ? {
					ok: true,
					stopped: 1
				} : {
					ok: false,
					stopped: 0,
					error: `tunnel '${args.tunnelId}' not found`
				};
			}
			if (args.action === "stop-all") return {
				ok: true,
				stopped: engine.stopAllTunnels(args.alias)
			};
			throw new Error(`unknown action '${String(args.action)}'`);
		}
	});
}
function sshClusterTool(engine) {
	return defineTool({
		name: "ssh_cluster",
		host: "explicit",
		description: "Run one command concurrently across selected SSH hosts; at least one aliases, environment, or tags filter is required.",
		parameters: {
			command: {
				type: "string",
				required: true,
				description: "The shell command to run on every matched host."
			},
			aliases: {
				type: "array",
				items: { type: "string" },
				description: "Optional alias filter; at least one of aliases, environment, or tags is required."
			},
			environment: {
				type: "string",
				description: "Optional environment filter; at least one selector is required."
			},
			tags: {
				type: "array",
				items: { type: "string" },
				description: "Optional ALL-tags filter; at least one selector is required."
			},
			timeoutMs: {
				type: "integer",
				description: "Per-host command execution timeout in milliseconds (default 60000); it does not extend the connection and authentication ceiling (the dsh-ssh connectTimeoutMs setting)."
			},
			maxWorkers: {
				type: "integer",
				description: "Concurrency cap (default 8)."
			}
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: { results: {
					type: "array",
					required: true,
					items: {
						type: "object",
						additionalProperties: false,
						properties: {
							alias: {
								type: "string",
								required: true
							},
							ok: {
								type: "boolean",
								required: true
							},
							exitCode: { oneOf: [{ type: "integer" }, { type: "null" }] },
							timedOut: { type: "boolean" },
							stdout: { type: "string" },
							stderr: { type: "string" },
							durationMs: { type: "integer" },
							error: { type: "string" }
						}
					}
				} }
			},
			render: (_args, value) => text(renderCluster(value.results ?? []))
		},
		async execute(args, exec) {
			if (!hasClusterSelector(args)) throw new Error("ssh_cluster requires aliases, environment, or tags to limit the target set");
			return { results: await engine.cluster({
				...args,
				signal: exec.signal
			}) };
		}
	});
}
//#endregion
//#region src/mount-once.ts
/**
* Keeps one live mount per package while preserving a mount refused during an overlapping reload.
* A refused live fiber waits for the holder and replays unless its own fiber disposes first.
* MOUNTED is a cross-repository Set contract; WAITERS is additive and tolerates foreign MOUNTED values.
* Global symbols let npm and linked copies share one verdict.
*/
/** Cross-repository contract: package names currently mounted; the value must remain a Set. */
const MOUNTED = Symbol.for("dsh-web.mounted-plugins");
/** Additive key for mounts waiting on a live holder. */
const WAITERS = Symbol.for("dsh-web.mounted-plugins.waiters");
/**
* Repairs a foreign MOUNTED value to a Set so an incompatible build cannot break every family mount.
*/
function mountedSet() {
	const registry = globalThis;
	const existing = registry[MOUNTED];
	if (existing instanceof Set) return existing;
	const created = /* @__PURE__ */ new Set();
	registry[MOUNTED] = created;
	return created;
}
function mountWaiters() {
	const registry = globalThis;
	return registry[WAITERS] ??= /* @__PURE__ */ new Map();
}
/** Wraps apply so one package name is live at a time; refused mounts wait for release unless their fiber disposes first. */
function mountOnce(packageName, fn) {
	const mount = (...args) => {
		const mounted = mountedSet();
		const ctx = args[0];
		if (mounted.has(packageName)) {
			const waiters = mountWaiters();
			const queue = waiters.get(packageName) ?? [];
			let alive = true;
			const pending = { run: () => {
				if (alive) mount(...args);
			} };
			queue.push(pending);
			waiters.set(packageName, queue);
			ctx?.effect?.(() => () => {
				alive = false;
				const index = queue.indexOf(pending);
				if (index >= 0) queue.splice(index, 1);
			});
			if (!alive) {
				const index = queue.indexOf(pending);
				if (index >= 0) queue.splice(index, 1);
			}
			return;
		}
		mounted.add(packageName);
		let released = false;
		const release = () => {
			if (released) return;
			released = true;
			mounted.delete(packageName);
			const waiters = mountWaiters();
			const queue = waiters.get(packageName);
			if (queue === void 0) return;
			waiters.delete(packageName);
			for (const waiter of queue.splice(0)) queueMicrotask(() => {
				try {
					waiter.run();
				} catch {}
			});
		};
		try {
			ctx?.effect?.(() => release);
			return fn(...args);
		} catch (error) {
			release();
			throw error;
		}
	};
	return mount;
}
//#endregion
//#region src/tool-surface.ts
/**
* Shares prompt placement and visibility conventions for model-facing tools.
* Tools register globally so scope restriction masks can withhold them; guidance renders only while a described tool remains visible.
* Structural types avoid forcing every package onto the same SDK services.
*/
/** Family prompt band between the deployment persona and PLAN_POLICY; shared ownership prevents accidental ties. */
const PLUGIN_TOOL_SECTION_ORDERS = {
	ssh: 150,
	"task-board": 200,
	agents: 220
};
/**
* Renders guidance only while at least one described tool is visible.
* PTC exposes only run_code to scoped lookup, so an active run_code falls back to the unscoped registry.
* A failed lookup keeps the guidance because stale text is recoverable; text for a removed tool is not.
*/
function visibleToolText(tools, toolNames, text) {
	if (tools === void 0) return () => text;
	return (context) => {
		for (const name of toolNames) try {
			if (tools.get(name, context.scope) !== void 0) return text;
		} catch {
			return text;
		}
		if (context.scope !== void 0 && toolNames.length > 0) try {
			if (tools.get("run_code", context.scope) !== void 0) {
				for (const name of toolNames) if (tools.get(name) !== void 0) return text;
			}
		} catch {
			return text;
		}
		return "";
	};
}
//#endregion
//#region src/index.ts
const name = "ssh";
const inject = [
	"webServer",
	"tools",
	"systemPrompt"
];
/**
* The Host derives this entry's settings form from this schema. Every field is
* volatile so edits reach the running instance without a remount.
*/
const Config = z.object({
	announceToAgent: z.boolean().default(false).volatile(),
	enabled: z.boolean().default(true).volatile(),
	terminalFontFamily: z.string().default("").volatile(),
	connectTimeoutMs: z.number().step(1).min(1e3).max(6e5).default(DEFAULT_CONNECT_TIMEOUT_MS).volatile().description("TCP connect, SSH key exchange and user authentication timeout in milliseconds; raise it for hosts whose authentication is slow.")
});
/** Schema defaults for hand-built contexts; the loader applies them normally. */
const DEFAULT_ANNOUNCE = false;
const DEFAULT_ENABLED = true;
function readConfigField(field, fallback) {
	if (field === void 0) return fallback;
	if (typeof field === "object" && field !== null && typeof field.get === "function") {
		const value = field.get();
		return value === void 0 ? fallback : value;
	}
	return field;
}
function profileConfig(ctx) {
	const config = ctx.fiber.entry?.options?.config;
	if (typeof config !== "object" || config === null || Array.isArray(config)) return void 0;
	return config;
}
const SECTION_ORDER = PLUGIN_TOOL_SECTION_ORDERS.ssh;
const SSH_TOOL_NAMES = [
	"ssh_list",
	"ssh_exec",
	"ssh_upload",
	"ssh_download",
	"ssh_tunnel",
	"ssh_cluster"
];
const SSH_GUIDANCE = "本机已安装 dsh-ssh 插件（DSH 远程 SSH 运维）：侧边栏「SSH」入口；在 dsh-web 插件全家桶仓库（packages/dsh-ssh）统一维护。能力：主机配置存 $DSH_HOME/dsh-ssh.json（默认 ~/.dsh）（可从 ~/.ssh/config 导入）；持久连接池复用长连接（空闲 30 分钟自动断开）；ssh_list 列出主机、ssh_exec 执行远程命令、ssh_upload/ssh_download 传输文件、ssh_tunnel 本地端口转发（访问远程数据库/内网服务）、ssh_cluster 按 aliases/environment/tags 至少一种非空 selector 筛选后集群并发执行；支持密钥/密码/ssh-agent 认证、passphrase 密钥、ProxyJump 跳板机（别名或 [user@]host[:port] 地址）与 OpenSSH 语义的 ProxyCommand（跳过堡垒机客户端场景，只能由用户在 GUI 配置，agent 不可写）；Web 终端走 WebSocket。限制：主机操作由用户在 GUI 中配置后 agent 方可使用；密码、密钥口令与导入的私钥正文由系统钥匙串中的主密钥加密，配置文件只存密文；命令输出原样返回、可能含敏感信息；断线重连可能重放非幂等命令；传输/执行消耗真实远程资源，先确认再操作。路径区分：本机（dsh host）上的文件与命令一律用本地工具（read / write / edit / bash），ssh_* 工具只针对远程主机上的路径。用户提到「SSH / 远程服务器 / 服务器操作 / 跳板机 / 隧道 / 部署 / 上传下载」时即指本插件，请据此协作。";
/** Forward the public host summary while withholding the privileged ProxyCommand text. */
function toServiceHost(summary) {
	const { proxyCommand: _proxyCommand, ...host } = summary;
	return host;
}
/** Forward to the existing engine so consumers share one Host store and connection pool. */
function createService(engine) {
	return {
		apiVersion: 1,
		hosts: {
			list: () => engine.list().map(toServiceHost),
			find: (alias) => {
				const summary = engine.find(alias);
				return summary === void 0 ? void 0 : toServiceHost(summary);
			}
		},
		exec: (alias, command, options) => engine.exec(alias, command, options?.timeoutMs, options?.signal),
		upload: (alias, localPath, remotePath) => engine.upload(alias, localPath, remotePath, false),
		download: (alias, remotePath, localPath) => engine.download(alias, remotePath, localPath)
	};
}
function createApply(createStore = () => new HostStore()) {
	return mountOnce("@linxin666/dsh-ssh", (ctx, config) => {
		applyImpl(ctx, config, createStore());
	});
}
const apply = createApply();
function applyImpl(ctx, config, store) {
	const engine = new SshEngine(store, { connectTimeoutMs: readConfigField(config?.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS) });
	ctx.effect(() => () => {
		engine.dispose();
	}, "dsh-ssh: engine");
	const resolve = () => {
		let enabled = readConfigField(config?.enabled, DEFAULT_ENABLED);
		if (enabled === false && profileConfig(ctx)?.enabled === void 0 && store.hasStoredHosts()) enabled = true;
		return {
			announceToAgent: readConfigField(config?.announceToAgent, DEFAULT_ANNOUNCE),
			enabled
		};
	};
	const { routes, upgrade, terminalSessions } = makeRoutes({
		store,
		engine,
		connection: captureConnection(ctx, "dsh-ssh: connection trust")
	});
	let disposeRoutes;
	const tools = [
		sshListTool(engine),
		sshExecTool(engine),
		sshUploadTool(engine),
		sshDownloadTool(engine),
		sshTunnelTool(engine),
		sshClusterTool(engine)
	];
	let disposeTools;
	let disposeSection;
	let disposeService;
	const sync = () => {
		engine.setConnectTimeout(readConfigField(config?.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS));
		const value = resolve();
		const wantSection = value.enabled && value.announceToAgent;
		if (!wantSection && disposeSection !== void 0) {
			disposeSection();
			disposeSection = void 0;
		}
		if (!value.enabled) {
			if (disposeRoutes !== void 0) {
				disposeRoutes();
				disposeRoutes = void 0;
			}
			if (disposeTools !== void 0) {
				disposeTools();
				disposeTools = void 0;
			}
			if (disposeService !== void 0) {
				disposeService();
				disposeService = void 0;
			}
			return;
		}
		if (wantSection && disposeSection === void 0) disposeSection = ctx.systemPrompt.section({
			name: "plugin:dsh-ssh",
			order: SECTION_ORDER,
			text: visibleToolText(ctx.tools, SSH_TOOL_NAMES, SSH_GUIDANCE)
		});
		if (disposeRoutes === void 0) disposeRoutes = ctx.effect(() => {
			const disposers = routes.map((route) => ctx.webServer.register(route));
			const upgradeDisposer = ctx.webServer.registerUpgrade(upgrade);
			return () => {
				for (const dispose of disposers) dispose();
				upgradeDisposer();
				terminalSessions.dispose();
			};
		}, "dsh-ssh: routes");
		if (disposeTools === void 0) disposeTools = ctx.effect(() => {
			const disposers = tools.map((tool) => ctx.tools.register(tool));
			return () => {
				for (const dispose of disposers) dispose();
			};
		}, "dsh-ssh: tools");
		if (disposeService === void 0 && typeof ctx.provide === "function") disposeService = ctx.provide(DSH_SSH_SERVICE, createService(engine));
	};
	ctx.on("loader/volatile-update", () => {
		sync();
	});
	sync();
}
//#endregion
export { Config, SSH_GUIDANCE, apply, createApply, inject, name };
