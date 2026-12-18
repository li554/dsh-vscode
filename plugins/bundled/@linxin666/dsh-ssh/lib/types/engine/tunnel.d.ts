import { type Server as NetServer, type Socket } from 'node:net';
import type { TunnelInfo } from '../protocol.ts';
import { type PoolEngine, type PoolRecord } from './connection-pool.ts';
export interface TunnelRecord {
    info: TunnelInfo;
    server: NetServer;
    alias: string;
    /** Pinned pooled connection; sibling tunnels on one alias may share it. */
    record: PoolRecord;
    sockets: Set<Socket>;
    detachLink?: () => void;
}
export interface TunnelEngine extends PoolEngine {
    readonly tunnels: Map<string, TunnelRecord>;
    nextTunnelId: number;
}
/** Start a local port-forward tunnel bound to 127.0.0.1. */
export declare function startTunnel(engine: TunnelEngine, alias: string, options: {
    remotePort: number;
    remoteHost?: string;
    localPort?: number;
}): Promise<TunnelInfo>;
export declare function listTunnels(engine: TunnelEngine): TunnelInfo[];
export declare function stopTunnel(engine: TunnelEngine, id: string): boolean;
export declare function stopAllTunnels(engine: TunnelEngine, alias?: string): number;
