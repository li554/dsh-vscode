/**
 * Contract-code copy mapping: the transport returns stable codes, the client
 * localizes them through its own dictionaries. Unknown codes are failures, never
 * successes, and fall back to the generic internal message.
 *
 * @module dsh-rewind/client/errors
 */
import type { RewindKey } from './locales.ts';
/** The dictionary key for one contract failure code. */
export declare function contractErrorKey(code: string): RewindKey;
/** The dictionary key for one file-effect availability reason. */
export declare function availabilityKey(reason: string): RewindKey;
