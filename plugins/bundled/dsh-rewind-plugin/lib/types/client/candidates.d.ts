/**
 * Candidate row mapping for the `/rewind` popupSelect: the host supplies the
 * targets; this module formats their clock and row copy.
 *
 * @module dsh-rewind/client/candidates
 */
import type { SelectOption } from '@deepseek-ai/dsh-client-ui-commands/client';
import type { RewindKey } from './locales.ts';
type Translate = (key: RewindKey, params?: Record<string, unknown>) => string;
/** One selectable rewind target. */
export interface RewindCandidate {
    /** Absolute log seq of the `user/message` event. */
    readonly seq: number;
    /** Unix epoch ms of the event. */
    readonly time: number;
    /** Plain-text preview supplied by the host. */
    readonly preview: string;
}
/** Map typed candidates to popupSelect rows. */
export declare function rewindOptionsFromCandidates(candidates: readonly RewindCandidate[], t: Translate): SelectOption[];
export {};
