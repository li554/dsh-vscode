import type { ClusterResult, ExecResult, SshHostSummary, TestResult, TransferProgress, TunnelInfo } from './protocol.ts';
import type { HostStore } from './store.ts';
import { type EngineOptions, type KeyboardInteractiveHandler, type PoolRecord } from './engine/connection-pool.ts';
import { type ShellSession } from './engine/pty.ts';
import { type TunnelRecord } from './engine/tunnel.ts';
export type { EngineOptions, KeyboardInteractiveHandler } from './engine/connection-pool.ts';
export type { ShellSession } from './engine/pty.ts';
export type { PoolRecord } from './engine/connection-pool.ts';
export type { TunnelRecord } from './engine/tunnel.ts';
export declare class SshEngine {
    readonly store: HostStore;
    readonly opts: Required<EngineOptions>;
    readonly pool: Map<string, PoolRecord>;
    readonly acquireQueue: Map<string, Promise<PoolRecord>>;
    readonly tunnels: Map<string, TunnelRecord>;
    nextTunnelId: number;
    private sweepTimer;
    constructor(store: HostStore, options?: EngineOptions);
    /** Apply the pre-ready ceiling to future connects; pooled connections keep serving until they reconnect. */
    setConnectTimeout(timeoutMs: number): void;
    /** Secret-free host list, optionally filtered by query. */
    list(query?: string): SshHostSummary[];
    find(alias: string): SshHostSummary | undefined;
    exec(alias: string, command: string, timeoutMs?: number, signal?: AbortSignal): Promise<ExecResult>;
    cluster(options: {
        command: string;
        aliases?: string[];
        environment?: string;
        tags?: string[];
        timeoutMs?: number;
        maxWorkers?: number;
        signal?: AbortSignal;
    }): Promise<ClusterResult[]>;
    /** Open a PTY shell on a standalone connection outside the pool. */
    openShell(alias: string, size: {
        cols: number;
        rows: number;
    }, onKeyboardInteractive?: KeyboardInteractiveHandler): Promise<ShellSession>;
    upload(alias: string, localPath: string, remotePath: string, recursive: boolean, onProgress?: (progress: TransferProgress) => void): Promise<{
        bytes: number;
        files: number;
    }>;
    download(alias: string, remotePath: string, localPath: string, onProgress?: (progress: TransferProgress) => void, maxBytes?: number): Promise<{
        bytes: number;
    }>;
    ls(alias: string, path: string): Promise<import('./protocol.ts').RemoteDirEntry[]>;
    /** Start a local port-forward tunnel bound to 127.0.0.1. */
    startTunnel(alias: string, options: {
        remotePort: number;
        remoteHost?: string;
        localPort?: number;
    }): Promise<TunnelInfo>;
    listTunnels(): TunnelInfo[];
    stopTunnel(id: string): boolean;
    stopAllTunnels(alias?: string): number;
    /** Stop tunnels and close the pooled connection so deleted or changed hosts cannot keep stale authentication. */
    dropAlias(alias: string): void;
    test(alias: string): Promise<TestResult>;
    dispose(): void;
}
