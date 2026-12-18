import { readFileSync } from "node:fs";
import { join, parse } from "node:path";
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
//#region src/providers/process.ts
var ProcessError = class extends Error {
	reason;
	constructor(message, reason) {
		super(message);
		this.reason = reason;
		this.name = "ProcessError";
	}
};
const DEFAULT_MAX_OUTPUT_BYTES = 2097152;
const runProcess = (command, args, options) => new Promise((resolve, reject) => {
	const label = options.label ?? "mnemon";
	const child = spawn(command, [...args], {
		stdio: [
			"ignore",
			"pipe",
			"pipe"
		],
		shell: false,
		windowsHide: true,
		...options.cwd === void 0 ? {} : { cwd: options.cwd },
		...options.env === void 0 ? {} : { env: options.env }
	});
	const maxOutputBytes = options.maxOutputBytes ?? 2097152;
	let stdout = "";
	let stderr = "";
	const stdoutDecoder = new StringDecoder("utf8");
	const stderrDecoder = new StringDecoder("utf8");
	let outputBytes = 0;
	let settled = false;
	let killTimer;
	const stop = () => {
		if (child.exitCode !== null || child.signalCode !== null) return;
		child.kill("SIGTERM");
		killTimer = setTimeout(() => {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		}, 1500);
	};
	const finish = (error, result) => {
		if (settled) return;
		settled = true;
		clearTimeout(timeout);
		options.signal?.removeEventListener("abort", abort);
		if (error === null) resolve(result);
		else reject(error);
	};
	const abort = () => {
		stop();
		finish(new ProcessError(`${label} command aborted: ${String(options.signal?.reason ?? "cancelled")}`, "aborted"));
	};
	const append = (target, chunk) => {
		if (settled) return;
		outputBytes += chunk.byteLength;
		if (outputBytes > maxOutputBytes) {
			stop();
			finish(new ProcessError(`${label} output exceeded ${maxOutputBytes} bytes`, "output-limit"));
			return;
		}
		if (target === "stdout") stdout += stdoutDecoder.write(chunk);
		else stderr += stderrDecoder.write(chunk);
	};
	child.stdout.on("data", (chunk) => {
		append("stdout", chunk);
	});
	child.stderr.on("data", (chunk) => {
		append("stderr", chunk);
	});
	child.on("error", (error) => {
		finish(new ProcessError(`failed to launch ${label} (${JSON.stringify(command)}): ${error.message}`, "launch"));
	});
	child.on("close", (exitCode, signal) => {
		if (killTimer !== void 0) clearTimeout(killTimer);
		stdout += stdoutDecoder.end();
		stderr += stderrDecoder.end();
		finish(null, {
			stdout,
			stderr,
			exitCode,
			...signal === null || signal === void 0 ? {} : { signal }
		});
	});
	const timeout = setTimeout(() => {
		stop();
		finish(new ProcessError(`${label} did not respond within ${options.timeoutMs}ms`, "timeout"));
	}, options.timeoutMs);
	if (options.signal?.aborted === true) abort();
	else options.signal?.addEventListener("abort", abort, { once: true });
});
function directory(raw) {
	if (!raw) return;
	let value = raw.trim();
	if (value.startsWith("\"") && value.endsWith("\"")) value = value.slice(1, -1).replaceAll("\\\\", "\\");
	else if (value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1);
	if (/[\x00-\x1f]/u.test(value)) return;
	return /^[a-z]:[\\/]/iu.test(value) || parse(value).root === "/" ? value : void 0;
}
function settings(file) {
	try {
		return readFileSync(file, "utf8");
	} catch {
		return "";
	}
}
function configuredWindowsBins(env, home) {
	const variables = new Map(Object.entries(env).map(([key, value]) => [key.toUpperCase(), value]));
	const get = (name) => directory(variables.get(name));
	const user = settings(get("NPM_CONFIG_USERCONFIG") ?? join(home, ".npmrc"));
	const xdg = get("XDG_CONFIG_HOME");
	const pnpm = get("PNPM_CONFIG_HOME") ?? (xdg ? join(xdg, "pnpm") : join(get("LOCALAPPDATA") ?? join(home, "AppData", "Local"), "pnpm", "config"));
	const globalBin = /^[ \t]*global-bin-dir[ \t]*=[ \t]*(.+)$/imu;
	const prefix = /^[ \t]*prefix[ \t]*=[ \t]*(.+)$/imu;
	const nvm = get("NVM_SYMLINK");
	const global = get("NPM_CONFIG_GLOBALCONFIG") ?? (nvm && join(nvm, "etc", "npmrc"));
	return [get("PNPM_CONFIG_GLOBAL_BIN_DIR") ?? get("NPM_CONFIG_GLOBAL_BIN_DIR") ?? directory(settings(join(pnpm, "config.yaml")).match(/^globalBinDir:[ \t]*(.+)$/mu)?.[1]) ?? directory(user.match(globalBin)?.[1]) ?? directory(settings(join(pnpm, "rc")).match(globalBin)?.[1]), get("NPM_CONFIG_PREFIX") ?? directory(user.match(prefix)?.[1]) ?? (global && directory(settings(global).match(prefix)?.[1]))].filter((path) => path !== void 0);
}
//#endregion
export { runProcess as i, ProcessError as n, configuredWindowsBins as r, DEFAULT_MAX_OUTPUT_BYTES as t };
