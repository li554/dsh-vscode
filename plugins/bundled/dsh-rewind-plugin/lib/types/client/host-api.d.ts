/**
 * The browser half of the v1 engine contract: preview and commit over the
 * plugin's exact `/api/dsh-rewind/v1` routes.
 *
 * The transport decodes envelopes and stable error codes; it never invents
 * localized copy. Callers branch on `code` and localize through their own
 * dictionaries (`./errors.ts`), and must ignore unknown fields.
 *
 * @module dsh-rewind/client/host-api
 */
import type { RewindCandidate } from './candidates.ts';
/** Stable failure codes the v1 routes can return. */
export type ContractErrorCode = 'bad-request' | 'session-not-found' | 'target-missing' | 'head-changed' | 'turn-running' | 'commit-in-flight' | 'internal';
/** Why the file effect cannot run for a target. */
export type AvailabilityReason = 'no-checkpoint' | 'store-unsupported';
/** Contract vocabulary for a path the file effect leaves alone. */
export type ContractSkipReason = 'oversized' | 'parent-changed' | 'unsafe' | 'missing';
/** The content a rewind withdraws. */
export interface Withdraw {
    readonly text: string;
    /** Non-text content blocks, passed through from the host message. */
    readonly attachments: readonly unknown[];
}
/** One disk change the file effect would apply. */
export interface PreviewFileChange {
    readonly path: string;
    readonly action: 'restore' | 'delete';
}
/** One path the file effect leaves alone. */
export interface PreviewSkipped {
    readonly path: string;
    readonly reason: ContractSkipReason;
}
/** File effect description: the diff, or why it cannot run. */
export type FilesPreview = {
    readonly available: true;
    readonly changes: readonly PreviewFileChange[];
    readonly skipped: readonly PreviewSkipped[];
} | {
    readonly available: false;
    readonly reason: AvailabilityReason;
};
/** Result of `preview`. */
export interface PreviewValue {
    readonly headSeq: number;
    readonly withdraw: Withdraw;
    readonly files: FilesPreview;
}
/** File effect result after a commit. */
export type FilesCommit = {
    readonly applied: true;
    readonly restored: readonly string[];
    readonly deleted: readonly string[];
    readonly skipped: readonly PreviewSkipped[];
    readonly failed: readonly {
        readonly path: string;
        readonly message: string;
    }[];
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
/** One decoded contract failure; `code` is kept raw for forward compatibility. */
export interface ContractFailure {
    readonly kind: 'error';
    readonly code: string;
    readonly message: string;
}
/** A settled preview call; `null` is a timeout/transport failure. */
export type PreviewOutcome = {
    readonly kind: 'success';
    readonly value: PreviewValue;
} | ContractFailure | null;
/** A settled commit call; `null` is a timeout/transport failure. */
export type CommitOutcome = {
    readonly kind: 'success';
    readonly value: CommitValue;
} | ContractFailure | null;
/**
 * One rewind target: the log seq (commands and the steering row) or the
 * durable message id (the official `conversation.chat.user-actions` slot,
 * whose owner props carry no seq). The host resolves the id.
 */
export type RewindTarget = number | string;
/** Fetch one target's preview; the popover's registered transport. */
export type PreviewCall = (sessionId: string, target: RewindTarget) => Promise<PreviewOutcome>;
/**
 * Read the `/rewind` picker candidates from the Host's internal route.
 * NOT part of the v1 contract and not covered by its stability promise; the
 * picker covers the full surface (the store's 100-candidate window) rather than
 * only the loaded chat window.
 * @param sessionId - the session whose surface to list.
 * @returns candidates, or undefined when the internal read is unavailable.
 */
export declare function candidatesOverApi(sessionId: string): Promise<readonly RewindCandidate[] | undefined>;
/** Describe what a commit would do. */
export declare function previewOverApi(sessionId: string, target: RewindTarget): Promise<PreviewOutcome>;
/** Execute the requested effects against the previewed head. */
export declare function commitOverApi(sessionId: string, target: RewindTarget, headSeq: number, mode: 'conversation' | 'files' | 'both'): Promise<CommitOutcome>;
