/** The hidden data source for a rewind marker's withdrawn span. The Chat message
 * Definition rejects replace-surface markers, so this Definition publishes a
 * hidden node carrying the cut for the visibility wrapper.
 *
 * @module dsh-rewind/client/marker-node
 */
import { type RewindMarkerData } from './hidden.ts';
/** The view node this Definition publishes: a hidden context node plus the cut. */
interface MarkerViewNode {
    readonly key: string;
    readonly kind: 'context';
    readonly id: string;
    readonly target: string;
    readonly anchorSeq: number;
    /** The marker is appended while idle, outside any turn. */
    readonly location: {
        readonly kind: 'session';
    };
    readonly data: {
        readonly seq: number;
        readonly time: number;
        readonly content: readonly {
            readonly type?: string;
            readonly text?: unknown;
        }[];
        readonly source: unknown;
        readonly producer: {
            readonly role: 'inject';
            readonly label: string;
        };
        readonly form: null;
        readonly rewind: RewindMarkerData;
    };
    readonly visibility: 'hidden';
}
/** The event-registry registration shape this plugin uses. */
export interface MarkerEventRegistry {
    register(definition: unknown): () => void;
}
/** One marker Definition contribution. */
export interface RewindMarkerDefinition {
    readonly kind: string;
    readonly target: 'chat';
    readonly match: {
        readonly 'user/message': (event: unknown) => {
            readonly id: string;
            readonly role: 'start';
        } | null;
    };
    start(context: unknown, match: unknown): RewindMarkerData;
    buildViewNode(context: unknown): MarkerViewNode | null;
}
/**
 * Build the marker Definition. It matches only this plugin's marker: a
 * replacement-surface `user/message` carrying the producer source and a
 * non-empty durable source list. Content is deliberately not asserted; the
 * producer source is the distinguishing fact.
 * @returns the Definition the event registry registers.
 */
export declare function rewindMarkerDefinition(): RewindMarkerDefinition;
/**
 * Register the marker Definition for the caller's lifetime.
 * @param events - the `uiConversation.events` registry.
 * @returns the idempotent disposer.
 */
export declare function registerRewindMarker(events: MarkerEventRegistry): () => void;
export {};
