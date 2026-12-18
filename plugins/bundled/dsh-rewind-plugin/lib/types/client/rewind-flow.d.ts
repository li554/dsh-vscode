/**
 * dsh-rewind flow half: the executed rewind and its composer refill.
 *
 * This is the BEHAVIOR layer, deliberately free of any mounting decision. It
 * drives the v1 contract (preview → commit) and returns the withdrawn content
 * to the composer; the confirmation binder is the preview's `headSeq`, so the
 * commit either matches the state the user saw or fails without writing.
 *
 * The refill is event-driven: it runs only after THIS page's commit succeeded.
 * It must never scan loaded history for rewind commands — a session window
 * opens with only the tail page, so "a command already in the snapshot" cannot
 * be told apart from "executed in this page", and a history heuristic refilled
 * withdrawn text into the composer after switching sessions or restarting dsh.
 *
 * @module dsh-rewind/client/rewind-flow
 */
import type { SessionFace } from '@deepseek-ai/dsh-api-session-controller/client';
import { type RewindTarget } from './host-api.ts';
import { type MessageImageRef } from './hidden.ts';
/**
 * The session input facade's write face (structural, so the plugin
 * never imports the conversation UI package). `setDraft` replaces the whole
 * composer draft through the harness's own Lexical editor — the correct way
 * to restore the withdrawn text.
 */
interface ComposerDraftWriter {
    setDraft(text: string): void;
    /**
     * Return the keyboard to the composer with the caret it last held (the
     * facade's own `focus`). Optional so the DOM fallback and older faces still
     * restore the text.
     */
    focus?(): void;
}
/**
 * Fill the dsh composer with `text` through the `contenteditable`
 * DOM path. Used by `setComposerText` (the harness-facade-aware writer) as the
 * last-resort and by `runRewindAndFill` to put the withdrawn target message
 * back into the composer after a rewind. Best-effort — no composer match means
 * false, never a throw.
 * @param text - the draft text to write.
 * @param sessionId - the session whose composer to target.
 */
export declare function fillComposer(text: string, sessionId: string): boolean;
/**
 * Composer write: prefer the harness facade's `setDraft` (correct whole-draft
 * replace), then degrade to the DOM `fillComposer` (contenteditable). A facade
 * that throws (session teardown) is treated as absent so the DOM path still
 * restores the text. Never throws.
 * @param text - the withdrawn target message text.
 * @param facade - the session input draft writer, when reachable.
 * @param sessionId - the session whose composer the DOM fallback targets.
 * @returns whether a channel applied the text.
 */
export declare function writeComposer(text: string, facade: ComposerDraftWriter | undefined, sessionId: string): boolean;
/**
 * Execute one rewind through the v1 contract and, when the conversation effect
 * succeeded, put the withdrawn target message's text and images back into the
 * composer so the user can edit and re-send.
 *
 * @param session - the live session face the rewind targets.
 * @param target - the target user message: its seq, or its durable message id.
 * @param mode - `conversation` (context only) or `both` (context + files).
 * @param isMainViewSession - fill only the session the main view retains.
 * @param setComposerText - writes one session's composer draft.
 * @param restoreImages - restores the target's images into the composer draft.
 * @param failureText - localizes one stable contract failure code.
 */
export declare function runRewindAndFill(session: SessionFace, target: RewindTarget, mode: 'conversation' | 'both', isMainViewSession: (sessionId: string) => boolean, setComposerText: (sessionId: string, text: string) => boolean, restoreImages?: (sessionId: string, images: readonly MessageImageRef[]) => Promise<void>, failureText?: (code: string) => string): Promise<void>;
/**
 * The composer's text-holding element: the Lexical `contenteditable`
 * div `[data-composer-input]` (the facade `setDraft` is preferred in
 * `writeComposer`; this DOM path is the fallback). Scoped to the conversation
 * root DSH marks with `data-conversation-session`, so another mounted view's
 * composer can never be read or written.
 * @param sessionId - the session whose composer to find.
 */
export declare function composerSurface(sessionId: string): HTMLElement | null;
/** The current composer draft: the contenteditable `textContent`.
 * Empty when this session's composer is absent. Exported as a test seam (the
 * empty-composer guard in `runRewindAndFill`).
 * @param sessionId - the session whose composer to read. */
export declare function composerText(sessionId: string): string;
/**
 * The session-kind slice the durable-target gate reads — the session
 * snapshot's `subagent` cell, the Harness's own runtime signal for a
 * direct-subagent (child) session. Typed structurally so the plugin never
 * imports the session-controller snapshot contract.
 */
export interface SessionKindLike {
    /** Non-null exactly while this Session is addressed as a subagent child. */
    readonly subagent: unknown;
}
/**
 * Whether a session is rewind-inert: a direct-subagent (child) session.
 *
 * The Harness refuses every generic Session RPC for a subagent-owned identity
 * (`session/agent-busy`, "use subagent delivery for this child session"), so
 * `/rewind` can never execute there — the command's own admission is the
 * refusal, before any handler runs. A wired-up action in such a session would
 * therefore be dead UI (SiriLee/dsh-rewind#26). This mirrors the Harness's own
 * slash-command directory (which returns no commands for an addressed child)
 * and the Host's `isSubagentSession` skips: a child session gets no rewind
 * surface and records no snapshot.
 */
export declare function isRewindInertSession(snapshot: SessionKindLike): boolean;
export {};
