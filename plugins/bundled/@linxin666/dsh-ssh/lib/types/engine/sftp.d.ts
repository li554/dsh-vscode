import { type SFTPWrapper } from 'ssh2';
import type { RemoteDirEntry, TransferProgress } from '../protocol.ts';
import { type PoolEngine } from './connection-pool.ts';
export declare function walkLocalDir(root: string): string[];
export declare function upload(engine: PoolEngine, alias: string, localPath: string, remotePath: string, recursive: boolean, onProgress?: (progress: TransferProgress) => void): Promise<{
    bytes: number;
    files: number;
}>;
export declare function download(engine: PoolEngine, alias: string, remotePath: string, localPath: string, onProgress?: (progress: TransferProgress) => void, maxBytes?: number): Promise<{
    bytes: number;
}>;
export declare function ls(engine: PoolEngine, alias: string, path: string): Promise<RemoteDirEntry[]>;
/** Create a remote directory chain with a stat fast path and an ensured-prefix cache. */
export declare function ensureRemoteDir(sftp: SFTPWrapper, remote: string, ensuredDirs?: Set<string>): Promise<void>;
export declare function fastTransfer(sftp: SFTPWrapper, kind: 'put' | 'get', src: string, dst: string, concurrency: number, onProgress?: (progress: TransferProgress) => void): Promise<void>;
