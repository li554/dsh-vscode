//#region src/contracts.d.ts
type RuntimeMemoryTarget = 'memory' | 'user';
type RuntimeMemoryImportance = 'critical' | 'normal' | 'low';
type RuntimeMemoryAction = 'add' | 'replace' | 'remove';
interface RuntimeMemoryEntryOrigin {
  machine: string;
  label: string;
  at: string;
}
interface RuntimeMemoryEntry {
  content: string;
  created_at: string;
  updated_at: string;
  target: RuntimeMemoryTarget;
  importance: RuntimeMemoryImportance;
  pinned?: boolean;
  branches?: string[];
  origin?: RuntimeMemoryEntryOrigin;
}
interface RuntimeMemoryUsage {
  used: number;
  limit: number;
}
interface RuntimeMemoryTargetView extends RuntimeMemoryUsage {
  target: RuntimeMemoryTarget;
  entryCount: number;
  markdownPath: string;
  pinned?: {
    count: number;
    characters: number;
    limit: number;
  };
}
interface RuntimeMemorySnapshot {
  directory: string;
  sourcePath: string;
  revision: string;
  generatedAt: string;
  entries: RuntimeMemoryEntry[];
  targets: Record<RuntimeMemoryTarget, RuntimeMemoryTargetView>;
}
interface RuntimeMemoryCompactedEntry {
  content: string;
  importance: RuntimeMemoryImportance;
  pinned?: boolean;
  branches?: string[];
}
interface RuntimeMemoryMutation {
  action: RuntimeMemoryAction;
  target: RuntimeMemoryTarget;
  content?: string;
  oldText?: string;
  importance?: RuntimeMemoryImportance;
  matchBranches?: string[];
  branches?: string[];
}
type RuntimeMemoryMutationResult = {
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
interface RuntimeMemoryMaintenancePlan {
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
declare const RUNTIME_MEMORY_VERSION = 1;
declare const RUNTIME_ENTRY_DELIMITER = "\n§\n";
declare const RUNTIME_PINNED_PROJECTION_LIMIT = 1536;
declare function runtimePinnedProjection(entries: readonly RuntimeMemoryEntry[], target: RuntimeMemoryTarget): string;
declare function assertRuntimePinnedBudget(entries: readonly RuntimeMemoryEntry[]): void;
interface RuntimeMemoryLimits {
  readonly memory: number;
  readonly user: number;
}
declare const RUNTIME_MEMORY_LIMITS: RuntimeMemoryLimits;
declare const RUNTIME_MEMORY_LIMIT_MAX_BYTES: number;
declare const RUNTIME_BRANCH_NAME_MAX = 128;
declare const RUNTIME_BRANCH_NAME_PATTERN: RegExp;
declare const RUNTIME_BRANCHES_PER_ENTRY_MAX = 16;
declare function isValidRuntimeBranchName(branch: string): boolean;
declare function parseRuntimeBranches(value: unknown): string[] | undefined;
declare const RUNTIME_DIRECTORY = "runtime";
declare const RUNTIME_MEMORIES_FILE = "memories.json";
declare const RUNTIME_PROJECTION_FILES: {
  readonly user: "USER.md";
  readonly memory: "MEMORY.md";
};
declare const RUNTIME_LOCK_FILE = ".memories.lock";
declare const RUNTIME_LOCK_STALE_MS = 30000;
declare const RUNTIME_ARCHIVE_DIRECTORY = "archived";
declare const RUNTIME_ENTRY_MAX_BYTES: number;
type RuntimeEntryText = Pick<RuntimeMemoryEntry, 'target' | 'content'>;
declare function runtimeBytes(entries: ReadonlyArray<RuntimeEntryText>, target: RuntimeMemoryTarget): number;
declare function runtimeProjection(entries: ReadonlyArray<RuntimeEntryText>, target: RuntimeMemoryTarget): string;
interface RuntimeMemoriesSummary {
  valid: boolean;
  entries: number;
  user: number;
  memory: number;
}
declare function summarizeRuntimeMemories(value: unknown): RuntimeMemoriesSummary;
//#endregion
export { RUNTIME_ARCHIVE_DIRECTORY, RUNTIME_BRANCHES_PER_ENTRY_MAX, RUNTIME_BRANCH_NAME_MAX, RUNTIME_BRANCH_NAME_PATTERN, RUNTIME_DIRECTORY, RUNTIME_ENTRY_DELIMITER, RUNTIME_ENTRY_MAX_BYTES, RUNTIME_LOCK_FILE, RUNTIME_LOCK_STALE_MS, RUNTIME_MEMORIES_FILE, RUNTIME_MEMORY_LIMITS, RUNTIME_MEMORY_LIMIT_MAX_BYTES, RUNTIME_MEMORY_VERSION, RUNTIME_PINNED_PROJECTION_LIMIT, RUNTIME_PROJECTION_FILES, RuntimeMemoriesSummary, RuntimeMemoryAction, RuntimeMemoryCompactedEntry, RuntimeMemoryEntry, RuntimeMemoryEntryOrigin, RuntimeMemoryImportance, RuntimeMemoryLimits, RuntimeMemoryMaintenancePlan, RuntimeMemoryMutation, RuntimeMemoryMutationResult, RuntimeMemorySnapshot, RuntimeMemoryTarget, RuntimeMemoryTargetView, RuntimeMemoryUsage, assertRuntimePinnedBudget, isValidRuntimeBranchName, parseRuntimeBranches, runtimeBytes, runtimePinnedProjection, runtimeProjection, summarizeRuntimeMemories };