/**
 * Host ownership of the engine's command names.
 *
 * A client contribution may not share a name with a Host command. This state
 * starts optimistic (no Host owner) and is replaced only by a completed read of
 * the Session's Host catalog; a failed or superseded read keeps the previous
 * snapshot.
 *
 * @module dsh-rewind/client/command-conflicts
 */
import { type RewindCommand } from './command-names.ts';
/** Read one Session's Host command names; undefined when unavailable. */
export type ReadHostCommands = (sessionId: string) => Promise<readonly string[] | undefined>;
/** Latest known Host ownership of the engine's command names. */
export declare class CommandConflicts {
    private readonly read;
    private owns;
    private generation;
    /** @param read - one Session's Host catalog read. */
    constructor(read: ReadHostCommands);
    /** Whether the name is free; optimistic until a read completes. */
    allows(name: RewindCommand): boolean;
    /**
     * Replace the snapshot with one Session's catalog.
     * A stale read or a failed read leaves the previous snapshot in place.
     * @param sessionId - Session whose catalog applies.
     */
    check(sessionId: string): Promise<void>;
}
