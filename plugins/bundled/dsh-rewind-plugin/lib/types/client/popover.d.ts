/**
 * The rewind mode-selection popover (plain DOM, no React). Step two of the
 * `/rewind` text flow: the target is already fixed (the picked message); the
 * popover offers the two modes. Choosing "both" fetches the impact list over
 * the v1 contract preview route and shows it before confirming.
 *
 * The modes step keeps ONE shape while the background probe resolves: the
 * "conversation and files" entry stays mounted and only its hint and disabled
 * flag change, so the panel never resizes (the old note-box swap flashed).
 *
 * Keyboard: ↑/↓ move focus across the step's ACTION buttons only (the two
 * modes, or the confirm button on the impact step), Enter activates the
 * focused button (native), Esc is the keyboard twin of the ghost back button
 * (impact step) and of cancel (modes step); the ghosts are never in the arrow
 * cycle. The listener runs in the document capture phase so the keys are
 * stolen from the composer while the popover is open.
 *
 * @module dsh-rewind/client/popover
 */
import type { SessionFace } from '@deepseek-ai/dsh-api-session-controller/client';
import type { PreviewCall, RewindTarget } from './host-api.ts';
import type { RewindKey } from './locales.ts';
type Translate = (key: RewindKey, params?: Record<string, unknown>) => string;
export interface PopoverOptions {
    readonly session: SessionFace;
    /** The target message: its log seq, or its durable message id. */
    readonly target?: RewindTarget;
    readonly preview: string;
    /** The element the popover is positioned against (outside-click ignore target). */
    readonly anchor: HTMLElement;
    /** Preferred side of the anchor; defaults to above. */
    readonly placement?: 'above' | 'below';
    readonly t: Translate;
    /**
     * Execute one rewind in the given mode. The popover closes itself first;
     * the callback owns the preview/commit + composer-refill lifecycle (see
     * runRewindAndFill in rewind-flow.ts).
     */
    readonly onRewind?: (mode: 'conversation' | 'both') => void;
    /** Live file-checkpointing policy, for the incomplete-restore note. */
    readonly checkpointingEnabled?: boolean;
    /** Preview transport for this popover; defaults to the unavailable channel. */
    readonly previewCall?: PreviewCall;
    /** Return the keyboard to this session's composer when the popover closes. */
    readonly focusComposer?: (sessionId: string) => void;
    /** Pending variant: retract a pre-sent steering message (single-confirm flow). */
    readonly retract?: {
        readonly itemId: string;
        readonly text: string | null;
    };
    /** Pending variant: executed after the retract confirm closes the popover. */
    readonly onRetract?: () => void;
}
/** Close the current popover, if any, handing the keyboard back to its composer. */
export declare function closePopover(): void;
/** Open the mode-selection popover anchored near the given anchor. */
export declare function openPopover(opts: PopoverOptions): void;
export {};
