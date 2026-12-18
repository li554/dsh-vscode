/**
 * dsh-rewind client half: the `/rewind` and `/undo` client commands, the
 * command-face takeover service, the mode popover, the visibility layer and
 * the per-message rewind action.
 *
 * The action lives in the Chat row's official actions row (`mount.tsx`);
 * unclaimed steering uses `pending-mount.tsx`. The commands and the action
 * drive the v1 contract (preview → commit); `rewind-flow.ts` executes the
 * rewind and the composer refill.
 *
 * @module dsh-rewind/client
 */
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client';
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client';
export declare const name = "dsh-rewind";
export type { CommandTakeoverPermission, RewindCommandFace, RewindCommands } from './command-takeover.ts';
export type { ButtonTakeoverPermission, RewindButtons, RewindOpenInput } from './button-face.ts';
export type { RewindFace } from './face.ts';
declare module '@deepseek-ai/dsh-api-session-controller/client' {
    interface SessionReferenceSourceMap {
        /** One Host command catalog read for the session. */
        dshRewindCommands: unknown;
    }
}
export declare const inject: string[];
/**
 * The client plugin root context read by `apply(ctx)`. Local structural face:
 * the harness client context is a cordis `Context` augmented by runtime
 * services, so the plugin declares the subset it reads. `sessions` is the real
 * `ISessions` from `@deepseek-ai/dsh-api-session-controller`.
 */
export interface ClientContext {
    effect(execute: (() => Iterable<unknown>) | (() => void), label?: string): unknown;
    locale: {
        register(namespace: string, messages: Record<string, Record<string, string>>): unknown;
        bind(namespace: string): (key: string) => string;
        subscribe(cb: () => void): () => void;
    };
    sessions: ISessions;
    get(name: string): unknown;
    /** Client-root event subscription (the reset that invalidates the catalog). */
    on(event: string, listener: () => void): () => void;
    slots: unknown;
    commandUi: unknown;
    /** Register this bundle's public command-face service (`ctx.dshRewind`). */
    provide(name: string, value?: unknown): unknown;
    /** Per-entry configuration forms (this bundle's own entry included). */
    configForms: {
        get<T>(entryId: string): ConfigForm<T>;
    };
}
/**
 * Client plugin body: the client commands, the command-face takeover service,
 * locale, visibility and the settings card.
 * @param ctx - client root context carrying `slots`, `sessions`, `locale` and `commandUi`.
 */
export declare function apply(ctx: ClientContext): void;
