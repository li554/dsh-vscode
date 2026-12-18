export type RuntimeMemoryTarget = 'memory' | 'user';
export type RuntimeMemoryImportance = 'critical' | 'normal' | 'low';
export type RuntimeMemoryAction = 'add' | 'replace' | 'remove';
export interface RuntimeMemoryEntryOrigin {
    machine: string;
    label: string;
    at: string;
}
export interface RuntimeMemoryEntry {
    content: string;
    created_at: string;
    updated_at: string;
    target: RuntimeMemoryTarget;
    importance: RuntimeMemoryImportance;
    pinned?: boolean;
    branches?: string[];
    origin?: RuntimeMemoryEntryOrigin;
}
export interface RuntimeMemoryUsage {
    used: number;
    limit: number;
}
export interface RuntimeMemoryTargetView extends RuntimeMemoryUsage {
    target: RuntimeMemoryTarget;
    entryCount: number;
    markdownPath: string;
    pinned?: {
        count: number;
        characters: number;
        limit: number;
    };
}
export interface RuntimeMemorySnapshot {
    directory: string;
    sourcePath: string;
    revision: string;
    generatedAt: string;
    entries: RuntimeMemoryEntry[];
    targets: Record<RuntimeMemoryTarget, RuntimeMemoryTargetView>;
}
export interface RuntimeMemoryCompactedEntry {
    content: string;
    importance: RuntimeMemoryImportance;
    pinned?: boolean;
    branches?: string[];
}
export interface RuntimeMemoryMutation {
    action: RuntimeMemoryAction;
    target: RuntimeMemoryTarget;
    content?: string;
    oldText?: string;
    importance?: RuntimeMemoryImportance;
    matchBranches?: string[];
    branches?: string[];
}
export type RuntimeMemoryMutationResult = {
    success: true;
    message: string;
    target: RuntimeMemoryTarget;
    entryCount: number;
    usage: RuntimeMemoryUsage;
    added?: string;
    replaced?: {
        from: string;
        to: string;
    };
    removed?: string;
    archived?: {
        entries: number;
        path: string;
    };
    maintenance?: {
        kind: 'local-compaction' | 'mnemon-archive' | 'local-archive';
        runId: string;
        provider: string;
        summary: string;
        memoryBodyIds: string[];
    };
};
export interface RuntimeMemoryMaintenancePlan {
    revision: string;
    action: RuntimeMemoryAction;
    target: RuntimeMemoryTarget;
    entries: RuntimeMemoryEntry[];
    pending?: RuntimeMemoryCompactedEntry;
    excluded?: RuntimeMemoryEntry;
    used: number;
    projected: number;
    limit: number;
    requiresMaintenance: boolean;
    localArchive?: true;
}
export declare const RUNTIME_MEMORY_VERSION = 1;
export declare const RUNTIME_ENTRY_DELIMITER = "\n\u00A7\n";
export declare const RUNTIME_PINNED_PROJECTION_LIMIT = 1536;
export declare function runtimePinnedProjection(entries: readonly RuntimeMemoryEntry[], target: RuntimeMemoryTarget): string;
export declare function assertRuntimePinnedBudget(entries: readonly RuntimeMemoryEntry[]): void;
export interface RuntimeMemoryLimits {
    readonly memory: number;
    readonly user: number;
}
export declare const RUNTIME_MEMORY_LIMITS: RuntimeMemoryLimits;
export declare const RUNTIME_MEMORY_LIMIT_MAX_BYTES: number;
export declare const RUNTIME_BRANCH_NAME_MAX = 128;
export declare const RUNTIME_BRANCH_NAME_PATTERN: RegExp;
export declare const RUNTIME_BRANCHES_PER_ENTRY_MAX = 16;
export declare function isValidRuntimeBranchName(branch: string): boolean;
export declare function parseRuntimeBranches(value: unknown): string[] | undefined;
export declare const RUNTIME_DIRECTORY = "runtime";
export declare const RUNTIME_MEMORIES_FILE = "memories.json";
export declare const RUNTIME_PROJECTION_FILES: {
    readonly user: "USER.md";
    readonly memory: "MEMORY.md";
};
export declare const RUNTIME_LOCK_FILE = ".memories.lock";
export declare const RUNTIME_LOCK_STALE_MS = 30000;
export declare const RUNTIME_ARCHIVE_DIRECTORY = "archived";
export declare const RUNTIME_ENTRY_MAX_BYTES: number;
type RuntimeEntryText = Pick<RuntimeMemoryEntry, 'target' | 'content'>;
export declare function runtimeBytes(entries: ReadonlyArray<RuntimeEntryText>, target: RuntimeMemoryTarget): number;
export declare function runtimeProjection(entries: ReadonlyArray<RuntimeEntryText>, target: RuntimeMemoryTarget): string;
export interface RuntimeMemoriesSummary {
    valid: boolean;
    entries: number;
    user: number;
    memory: number;
}
export declare function summarizeRuntimeMemories(value: unknown): RuntimeMemoriesSummary;
export {};
