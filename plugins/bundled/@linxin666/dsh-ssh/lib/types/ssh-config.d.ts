/**
 * Minimal importer: expand Include, skip Match, use the first Host pattern,
 * support `~` and segment globs, resolve relative includes against the root
 * config directory, and never read one file twice.
 */
import type { ImportSkipBlock } from './protocol.ts';
export interface SshBlock {
    /** Raw Host line value, which may contain several patterns. */
    pattern: string;
    /** Lowercased option pairs; the last occurrence of a key wins. */
    props: Record<string, string>;
}
export interface SshConfigRead {
    blocks: SshBlock[];
    skipped: ImportSkipBlock[];
}
export declare function readSshConfigBlocks(configPath: string): SshConfigRead;
