/**
 * The ↶ action button: the one message-action control this plugin renders.
 *
 * The A2 mount injects it as a React child of a durable row's actions row; the
 * pending layer (`pending-mount.tsx`) portals the same button, with the retract
 * copy and a marker, into an unclaimed steering bubble.
 *
 * The action only records intent: a click opens the popover variant, which
 * confirms and runs the v1 commit or the queue mutation (see `popover.ts`,
 * `rewind-flow.ts`, `retract.ts`); the host remains the authority.
 *
 * @module dsh-rewind/client/action
 */
import type { ReactNode } from 'react';
import type { TakeoverStore } from './claim.ts';
import type { RewindKey } from './locales.ts';
import type { RowAction, RowActionRenderer } from './mount.tsx';
type Translate = (key: RewindKey, params?: Record<string, unknown>) => string;
/** The shared button's inputs. */
export interface RewindActionButtonProps {
    readonly t: Translate;
    /** Dictionary keys of the tooltip and the aria label. */
    readonly titleKey: RewindKey;
    readonly ariaKey: RewindKey;
    /** Mark the pre-admission variant: the pending layer uses it to skip its own button. */
    readonly pending?: boolean;
    /** Open the action's popover variant, anchored at the button. */
    readonly onOpen: (anchor: HTMLElement) => void;
}
/** The row's action chrome, matching the official Copy/branch buttons. */
export declare function RewindActionButton({ t, titleKey, ariaKey, pending, onOpen }: RewindActionButtonProps): ReactNode;
/** The A2 mount's action renderer (the steering row it takes over). */
export declare function rewindActionRenderer(t: Translate, eligible: (sessionId: string) => boolean, open: (row: RowAction, anchor: HTMLElement) => void, takeover: TakeoverStore): RowActionRenderer;
/** One durable user message addressed by the official user-action slot. */
export interface UserActionTarget {
    readonly sessionId: string;
    readonly messageId: string;
}
/** Minimal chat-node face for the target-text seed (identity and text blocks). */
interface ChatNodeText {
    readonly kind: string;
    readonly data: {
        readonly messageId?: string;
        readonly content?: readonly {
            readonly type: string;
            readonly text?: string;
        }[];
    };
}
/** The session-standard `useChat` selector hook, structurally typed. */
export interface UserActionSlotProps extends UserActionTarget {
    readonly useChat: <T>(selector: (snapshot: {
        readonly nodes: {
            values(): readonly ChatNodeText[];
        };
    }) => T) => T;
    readonly t: Translate;
}
/** The official `conversation.chat.user-actions` entry (durable message id). */
export declare function rewindSlotEntry(eligible: (sessionId: string) => boolean, open: (target: UserActionTarget, anchor: HTMLElement, text: string) => void, takeover: TakeoverStore): (props: UserActionSlotProps) => ReactNode;
export {};
