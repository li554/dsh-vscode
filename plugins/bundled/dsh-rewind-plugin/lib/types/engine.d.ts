/**
 * Host-internal rewind engine: the one pair of operations the command front
 * doors and the public v1 contract share. Inputs are plain data; results carry
 * stable codes and raw outcomes, never localized copy. Request validation,
 * HTTP/command framing and user-facing text belong to the adapters.
 *
 * The two effects are orthogonal: `conversation` cuts the model-visible surface
 * by appending one marker, `files` reconciles the target checkpoint against the
 * live disk. Neither operation keeps server-side plan state: the only binding
 * between preview and commit is the caller-supplied `headSeq`.
 *
 * @module dsh-rewind/engine
 */
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session';
import { SnapshotStore, type StoreSession } from './snapshot.ts';
/** The contract's major version, reported by `GET /v1/health`. */
export declare const CONTRACT_VERSION = 1;
/** Which of the two effects a commit executes. */
export type RewindMode = 'conversation' | 'files' | 'both';
/** Why the file effect cannot run for the target. */
export type AvailabilityReason = 'no-checkpoint' | 'store-unsupported';
/** Contract vocabulary for a path the file effect leaves alone. */
export type ContractSkipReason = 'oversized' | 'parent-changed' | 'unsafe' | 'missing';
/** Contract vocabulary for an expected failure. */
export type EngineErrorCode = 'target-missing' | 'head-changed' | 'turn-running' | 'commit-in-flight' | 'internal';
/** One path the file effect leaves alone. */
export interface ContractSkipped {
    readonly path: string;
    readonly reason: ContractSkipReason;
}
/** One failed file write, with the raw error text (not stable). */
export interface ContractFailed {
    readonly path: string;
    readonly message: string;
}
/** The content a rewind withdraws, for the caller to refill or resend. */
export interface Withdraw {
    /** Joined text blocks of the target user message. */
    readonly text: string;
    /** The target's non-text content blocks, passed through unchanged. */
    readonly attachments: readonly ContentBlock[];
}
/** File effect preview: either the diff list or why it cannot run. */
export type FilesPreview = {
    readonly available: true;
    /** Disk changes the commit would apply, sorted by path. */
    readonly changes: readonly {
        readonly path: string;
        readonly action: 'restore' | 'delete';
    }[];
    readonly skipped: readonly ContractSkipped[];
} | {
    readonly available: false;
    readonly reason: AvailabilityReason;
};
/** Result of `preview`: the session head plus the two effect descriptions. */
export interface PreviewValue {
    readonly headSeq: number;
    readonly withdraw: Withdraw;
    readonly files: FilesPreview;
}
/** File effect result: either the applied diff or why it did not run. */
export type FilesCommit = {
    readonly applied: true;
    readonly restored: readonly string[];
    readonly deleted: readonly string[];
    readonly skipped: readonly ContractSkipped[];
    readonly failed: readonly ContractFailed[];
} | {
    readonly applied: false;
    readonly reason: AvailabilityReason;
};
/** Result of `commit`: only the requested effects are present. */
export interface CommitValue {
    readonly conversation?: {
        readonly rewound: true;
    };
    readonly files?: FilesCommit;
}
/** One expected engine failure. Unexpected throws become `internal`. */
export interface EngineFailure {
    readonly ok: false;
    readonly code: EngineErrorCode;
    /** Diagnostic detail (not stable copy). */
    readonly message: string;
}
/** Either a successful value or a stable failure code. */
export type EngineResult<T> = {
    readonly ok: true;
    readonly value: T;
} | EngineFailure;
/** Everything one mounted engine needs from the host. */
export interface RewindEngineDeps {
    readonly store: SnapshotStore;
    /** Store warnings and diagnostics; defaults to silently dropping them. */
    log?(message: string): void;
}
/** The target's `user/message` id, or undefined when the event is not one. */
export declare function targetMessageIdOf(events: readonly SessionEvent[], targetSeq: number): string | undefined;
/**
 * The target's seq for one durable `user/message` id, or undefined. The
 * official user-action slot addresses a message by identity, so this is the
 * only lookup the v1 routes need for it.
 */
export declare function seqOfUserMessage(events: readonly SessionEvent[], messageId: string): number | undefined;
/** Build the host-independent session facts the store loader needs. */
export declare function storeSessionOf(session: Session): Promise<StoreSession>;
/** Load a session's checkpoint store once, logging its one-time warnings. */
export declare function ensureStoreSession(store: SnapshotStore, session: Session, log: (message: string) => void): Promise<void>;
/**
 * Wait until an agent reaches idle (a running turn stops), or the deadline/abort
 * hits. Uses the agent's own `whenIdle()` — the loop's activity promise — so a
 * `maintenance` phase, which reads `idle` in `status`, is still followed.
 */
export declare function waitForAgentIdle(agent: Agent, signal: AbortSignal | undefined, timeoutMs?: number): Promise<boolean>;
/** The mount's rewind engine: per-session commit exclusion plus the two operations. */
export declare class RewindEngine {
    private readonly deps;
    /** Sessions with a commit currently executing. */
    private readonly inflight;
    constructor(deps: RewindEngineDeps);
    /** Whether a commit owns this session right now (the checkpoint pipeline skips then). */
    isCommitting(sessionId: string): boolean;
    /**
     * Describe what a commit would do. Read-only and repeatable: it never appends,
     * restores, cancels or mutates checkpoint state.
     */
    preview(input: {
        readonly session: Session;
        readonly seq: number;
    }): Promise<EngineResult<PreviewValue>>;
    /**
     * Execute the requested effects after binding to the caller's session head.
     * The order is fixed: validate the target, reserve the session, compare the
     * head (no cancellation yet), then, for a conversation effect, cancel and
     * await quiescence BEFORE planning the surface. A mismatch causes neither a
     * write nor a cancellation; planning after the wait lets the marker cover
     * surface events an in-flight tool appends during cancellation.
     */
    commit(input: {
        readonly agent: Agent;
        readonly seq: number;
        readonly headSeq: number;
        readonly mode: RewindMode;
        readonly signal?: AbortSignal;
    }): Promise<EngineResult<CommitValue>>;
    /** Resolve one seq to its human user message, or `target-missing`. */
    private targetEventOf;
    /** Describe the file effect for one target, including why it cannot run. */
    private previewFiles;
    /** Apply the file effect for one target, or report why it did not run. */
    private commitFiles;
    private log;
    /** Convert an expected failure or an unexpected throw into a result. */
    private failure;
}
