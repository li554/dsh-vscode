/** Cluster execution requires at least one non-empty target filter. */
import type { ClusterResult } from '../protocol.ts';
import { type PoolEngine } from './connection-pool.ts';
export interface ClusterSelector {
    aliases?: string[];
    environment?: string;
    tags?: string[];
}
export declare function hasClusterSelector(options: ClusterSelector): boolean;
interface ClusterOptions extends ClusterSelector {
    command: string;
    timeoutMs?: number;
    maxWorkers?: number;
    /** Forward caller cancellation to every host command. */
    signal?: AbortSignal;
}
export declare function cluster(engine: PoolEngine, options: ClusterOptions): Promise<ClusterResult[]>;
export {};
