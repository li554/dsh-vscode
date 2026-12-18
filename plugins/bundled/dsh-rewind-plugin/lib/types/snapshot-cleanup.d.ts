/**
 * Snapshot cleanup policy: the live policy and the auto-sweep. Kept
 * free of host wiring so the policy and the sweep are unit-testable in
 * isolation; `src/index.ts` is the only consumer.
 *
 * Semantics (the "cleanup" vocabulary deliberately avoids "retention"):
 * - `enabled` toggles the AUTOMATIC sweep. `false` (the default) keeps
 *   every snapshot — the pre-feature behavior.
 * - `maxAgeDays` is the only "keep" knob: a finished session dir whose newest
 *   member stamp is older than this many days of idle is removed by a sweep.
 *   `0`/negative/non-integer are rejected, so a broken value can never steer
 *   the sweep into deleting everything.
 * - The policy is this plugin entry's live configuration (`autoCleanupEnabled` /
 *   `autoCleanupMaxAgeDays` — named for what they gate, because the entry's own
 *   `disabled:` flag sits beside them in the same document); an absent value is
 *   the safe default (off).
 *
 * @module dsh-rewind/snapshot-cleanup
 */
import type { Volatile } from '@deepseek-ai/cordis';
/** The cleanup policy, as resolved from this plugin entry's configuration. */
export interface CleanupConfig {
    readonly enabled: boolean;
    readonly maxAgeDays: number;
}
/** The default keep threshold: finished sessions idle > 30 days are pruned. */
export declare const DEFAULT_MAX_AGE_DAYS = 30;
/** The safe default policy (off) — a missing/corrupt value behaves like this. */
export declare const DEFAULT_CLEANUP_CONFIG: CleanupConfig;
/**
 * The live configuration slice the cleanup policy reads: the two schema fields
 * the host resolves into stable references before `apply` runs. The host's
 * `Config` schema (see `src/index.ts`) declares both as `.volatile()`, which is
 * what makes them user-editable in the Plugins page and live-updated without a
 * restart. These are the DOCUMENT's field names; the resolved policy keeps its
 * own ({@link CleanupConfig}).
 */
export interface CleanupSettings {
    readonly autoCleanupEnabled: Volatile<boolean>;
    readonly autoCleanupMaxAgeDays: Volatile<number>;
}
/** The slice of a store `runAutoCleanupCheck` needs (pruneStale). */
export interface AutoCleanupPruner {
    pruneStale(opts: {
        keepActiveId?: string;
        maxAgeDays: number;
        dryRun?: boolean;
    }): Promise<unknown>;
}
/**
 * The automatic-cleanup check. Loads the live policy and, when it is enabled,
 * runs the sweep. Dependencies (store, logger) are injected so the composition
 * is unit-testable without a host. Never rejects: an unavailable config
 * fail-closes (no deletion) and logs, and a prune failure logs.
 *
 * `sessionId` is the active session directory that must never be pruned.
 * `signal` is the caller's mount lifecycle: an abort before the prune stops the
 * sweep (a live plugin unload must not keep deleting under a disposed owner).
 */
export declare function runAutoCleanupCheck(deps: {
    pruner: AutoCleanupPruner;
    readConfig: () => Promise<{
        ok: true;
        config: CleanupConfig;
    } | {
        ok: false;
        error: string;
    }>;
    log: (msg: string) => void;
    /** Optional mount lifecycle signal; absent means "never cancelled". */
    signal?: AbortSignal;
}, sessionId: string | undefined): Promise<void>;
