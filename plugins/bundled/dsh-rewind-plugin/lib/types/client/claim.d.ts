/**
 * Third-party action-interface takeover: the full claim and the button face.
 *
 * A page claims the whole action interface by setting
 * `data-dsh-rewind-claim="<name>"` on the document root. The claim affects the
 * TRIGGER surface (row action, mode popover, pending retract buttons); the
 * engine, commands, visibility and configuration surface keep working.
 *
 * A client plugin can instead own only the row action's trigger through
 * `ctx.dshRewind.buttons.takeover()`; that gate hides the inline rewind button
 * and leaves the pending retract, commands, visibility and configuration
 * native. Both are render gates: `buttonYield` is true while either owns the
 * trigger. `uiOwner: self` ignores the full claim; the button face checks it
 * only when the takeover is requested.
 *
 * @module dsh-rewind/client/claim
 */
/** Who owns the action interface while a claim is present. */
export type UiOwner = 'auto' | 'self';
/** The document attribute a third-party UI sets to claim the action interface. */
export declare const CLAIM_ATTRIBUTE = "data-dsh-rewind-claim";
/** One resolved takeover state. */
export interface TakeoverSnapshot {
    /** The configured owner policy. */
    readonly owner: UiOwner;
    /** The claim's diagnostic name, when the attribute is present. */
    readonly claim: string | undefined;
    /** Whether the full action-interface claim yields the native triggers. */
    readonly claimed: boolean;
    /** Whether a client button-face takeover owns the row action trigger. */
    readonly buttonTaken: boolean;
    /** Whether the native row action must yield: full claim or button takeover. */
    readonly buttonYield: boolean;
}
/** The observable takeover state the client surfaces read. */
export interface TakeoverStore {
    getSnapshot(): TakeoverSnapshot;
    subscribe(listener: () => void): () => void;
}
/** The writable side the button face uses; renderers read `TakeoverStore` only. */
export interface TakeoverController extends TakeoverStore {
    /** Publish or clear a button-face takeover. */
    setButtonTaken(taken: boolean): void;
    dispose(): void;
}
/** Inputs the store needs from the client plugin. */
export interface TakeoverOptions {
    /** Read the live `uiOwner` setting. */
    readOwner(): UiOwner;
    /** Observe saved-setting changes. */
    subscribeOwner(listener: () => void): () => void;
    /** Document to observe; omitted outside a browser. */
    document?: Document;
}
/** The claim as written, trimmed, or undefined when absent/blank. */
export declare function claimOf(document: Document | undefined): string | undefined;
/**
 * Build the takeover store and start observing the claim attribute.
 * @param options - live owner policy, its subscription, and the document.
 * @returns the observable store plus its disposer.
 */
export declare function createTakeoverStore(options: TakeoverOptions): TakeoverController;
