/**
 * The client command face: `/rewind`, `/undo`, and the page-level takeover
 * service (`ctx.dshRewind.commands`) a third-party UI uses to own that face.
 * The service is client-only; the host half has no command takeover channel.
 *
 * @module dsh-rewind/client/command-takeover
 */
import type { CommandContribution } from '@deepseek-ai/dsh-client-ui-commands/client';
import type { UiOwner } from './claim.ts';
/** The handle a successful takeover returns. */
export interface CommandTakeoverPermission {
    /** Restore the engine's command surface; idempotent and inert after unload. */
    dispose(): void;
}
/** The takeover operation, exposed as `ctx.dshRewind.commands`. */
export interface RewindCommands {
    /**
     * Take the page's command face away from the engine.
     * @returns the permission that restores it, or `null` when the takeover was
     *   refused (the reason is logged and is not part of the API).
     */
    takeover(): Promise<CommandTakeoverPermission | null>;
}
/** The command half of `ctx.dshRewind` (see face.ts). */
export interface RewindCommandFace {
    readonly commands: RewindCommands;
}
/** Inputs the face needs from the client plugin. */
export interface CommandFaceOptions {
    /** The engine's client commands, in registration order. */
    readonly contributions: readonly CommandContribution[];
    /** Standard client command registration; a duplicate name throws. */
    register(contribution: CommandContribution): () => void;
    /** Close this command's open popups while the engine withdraws it. */
    dismiss(name: string): void;
    /** Read the live `uiOwner` setting (the same switch the action face uses). */
    readOwner(): UiOwner;
}
/** The engine-owned face plus the teardown the client fiber runs on unload. */
export interface CommandFace {
    readonly service: RewindCommandFace;
    dispose(): void;
}
/**
 * Register the engine's client commands and build the takeover service.
 * A refused registration costs only that name. The returned `dispose` removes
 * the commands with the client fiber and invalidates a held permission.
 * @param options - the engine commands, the command registry and the owner policy.
 * @returns the exposed service and its unload hook.
 */
export declare function createCommandFace(options: CommandFaceOptions): CommandFace;
