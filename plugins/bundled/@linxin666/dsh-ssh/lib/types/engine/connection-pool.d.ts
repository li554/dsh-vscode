import { StringDecoder } from 'node:string_decoder';
import { Client, type ConnectConfig } from 'ssh2';
import type { ExecResult, SshHostEntry } from '../protocol.ts';
import { type HostStore } from '../store.ts';
export interface EngineOptions {
    idleTimeoutMs?: number;
    /** Ceiling for TCP connect, key exchange, and authentication; passed to ssh2 readyTimeout. */
    connectTimeoutMs?: number;
    keepaliveIntervalMs?: number;
    /** Cap captured stdout/stderr bytes per exec. */
    maxOutputBytes?: number;
    defaultExecTimeoutMs?: number;
    defaultMaxWorkers?: number;
    sftpConcurrency?: number;
}
/** Default pre-ready ceiling; PAM/LDAP authentication can exceed shorter limits. */
export declare const DEFAULT_CONNECT_TIMEOUT_MS = 30000;
export declare const DEFAULTS: Required<EngineOptions>;
export interface PoolRecord {
    client: Client;
    hops: Client[];
    idleAt: number;
    /** Pinned connections are never swept. */
    pinned: boolean;
    broken: boolean;
    /** Running operations that block idle sweeping. */
    inFlight: number;
}
export interface PoolEngine {
    readonly store: HostStore;
    readonly opts: Required<EngineOptions>;
    readonly pool: Map<string, PoolRecord>;
    readonly acquireQueue: Map<string, Promise<PoolRecord>>;
}
export declare function buildConnectConfig(entry: SshHostEntry, sock: ConnectConfig['sock'] | undefined, opts: Required<EngineOptions>): ConnectConfig;
/** Native Windows OpenSSH agent pipe; ssh2 accepts it as a real endpoint, while `pageant` remains explicit. */
export declare const WINDOWS_AGENT_PIPE = "\\\\.\\pipe\\openssh-ssh-agent";
export declare function resolveAgentPath(agentPath?: string): string | undefined;
/**
 * Resolve forwarding through the configured path, SSH_AUTH_SOCK, then the
 * Windows OpenSSH pipe. Sharing authentication resolution keeps signing and
 * auth on one agent.
 */
export declare function resolveForwardAgentPath(agentPath?: string): string | undefined;
export type KeyboardInteractiveHandler = (name: string, instructions: string, instructionsLang: string, prompts: Array<{
    prompt: string;
    echo: boolean;
}>, finish: (responses: string[]) => void) => void;
/** Name the stalled phase because ssh2 reports one generic pre-ready timeout. */
export declare function readyTimeoutMessage(timeoutMs: number | undefined, handshakeComplete: boolean): string;
/** Match ssh2's stable timeout level rather than its reused message text. */
export declare function isReadyTimeout(error: Error): boolean;
export declare function connectClient(config: ConnectConfig, onKeyboardInteractive?: KeyboardInteractiveHandler): Promise<Client>;
export declare function appendOutput(target: {
    text: string;
    truncated: boolean;
    bytes?: number;
}, chunk: Buffer, maxBytes: number, decoder?: StringDecoder): void;
/** Parse `[user@]host[:port]`; IPv6 literals must be bracketed. */
export declare function parseJumpSpec(spec: string): {
    host: string;
    port?: number;
    user?: string;
} | undefined;
/**
 * Resolve an alias through its stored entry and any other value as an ad-hoc
 * address using the target's credentials. Address hops never inherit the
 * target's agent-forwarding opt-in.
 */
export declare function resolveHop(engine: PoolEngine, entry: SshHostEntry, spec: string): SshHostEntry;
/**
 * Connect each jump in order, then the target. A ProxyCommand transports its
 * own host, so seed the chain from the target or first hop that declares one.
 */
export declare function connectChain(engine: PoolEngine, entry: SshHostEntry, onKeyboardInteractive?: KeyboardInteractiveHandler): Promise<{
    client: Client;
    hops: Client[];
}>;
/** Prevent an in-flight acquire under stale config from entering the pool after completion. */
export declare function invalidateAlias(engine: PoolEngine, alias: string): void;
/** Make in-flight acquires tear down instead of entering a disposed pool. */
export declare function markPoolDisposed(engine: PoolEngine): void;
/** Connect or reuse the pooled chain without pinning it. */
export declare function acquire(engine: PoolEngine, alias: string): Promise<PoolRecord>;
/** Tear down only when the supplied record still owns the alias; a concurrent acquire may have replaced it. */
export declare function disposeRecord(engine: PoolEngine, alias: string, record?: PoolRecord): void;
export declare function endRecordChain(record: PoolRecord): void;
/** Close idle connections while preserving pinned and in-flight records. */
export declare function sweepPool(engine: PoolEngine): void;
export declare function withClient<T>(engine: PoolEngine, alias: string, fn: (client: Client) => Promise<T>, attempts?: number, signal?: AbortSignal): Promise<T>;
export declare function execCommand(engine: PoolEngine, alias: string, command: string, timeoutMs?: number, signal?: AbortSignal): Promise<ExecResult>;
